/**
 * Analytics orchestrator - live fetch for overview + per-post.
 * Caps concurrency to stay polite with platform APIs.
 * May persist a resolved TikTok public video id onto post_publications.
 */

import { and, desc, eq, gte, inArray, isNotNull, lte } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  connectedAccounts,
  postPublications,
  posts,
} from "../db/schema.js";
import {
  connectionScopeCondition,
  postScopeCondition,
} from "../lib/workspace/context.js";
import { requireWorkspaceSession } from "../lib/workspace/session.js";
import { rpcHttpError } from "../lib/rpc-http-error.js";
import {
  createAccountAccessResolver,
  type AccountAccessResolver,
} from "../lib/account-access-memo.js";
import { listActiveConnectedAccounts } from "../lib/connected-accounts.js";
import { mapPool } from "../lib/map-pool.js";
import {
  BATCH_METRIC_PLATFORMS,
  fetchPlatformPublicationMetrics,
  fetchPlatformPublicationMetricsBatch,
  type PlatformFetchResult,
} from "../lib/analytics/fetch-platform-metrics.js";
import { analyticsCoverage } from "../lib/analytics/coverage.js";
import {
  fromCachedRead,
  toCachedRead,
  type CachedAnalyticsRead,
} from "../lib/analytics/negative-cache.js";
import {
  loadTikTokBackfillContext,
  persistResolvedPlatformPostId,
} from "../lib/analytics/tiktok-video-claims.js";
import { isPlatformLive, livePlatformIds } from "../lib/live-platforms.js";
import {
  addZonedCalendarDays,
  calendarDayKey,
  parseDateWindow,
  startOfZonedDay,
} from "../lib/date-window.js";
import { getUserTimezone } from "../lib/resolve-scheduled-at.js";
import {
  createLiveRequestBudget,
} from "../lib/live-request-budget.js";
import {
  engagementTotal,
  missingAnalyticsScopes,
  reconnectScopesFromFetch,
  sumMetrics,
  type AnalyticsOverview,
  type AnalyticsSeriesPoint,
  type MetricMap,
  type PlatformBreakdownRow,
  type PostAnalyticsResult,
  type PublicationMetrics,
  type TopPostRow,
  type AccountReconnectHint,
} from "../lib/analytics/types.js";
import {
  PlatformApiCooldownError,
  platformFetchConcurrency,
  withPlatformBatchReadCache,
  withPlatformReadCache,
} from "../lib/platform-api-cache.js";

/** Cap live fan-out so overview RPCs stay within the request budget. */
const SAMPLE_LIMIT = 24;
/** All-accounts overview fans out across platforms - keep the page tighter. */
const ALL_ACCOUNTS_SAMPLE_LIMIT = 12;
const CONCURRENCY = 2;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Max days a series can span (mirrors the 365d preset ceiling). */
const MAX_SERIES_DAYS = 400;

/**
 * Platforms whose metrics depend on the requested window. Their cache key must
 * carry the window or a 7D read would be served for a 1Y request (and the
 * post-detail lifetime read would collide with the overview read).
 */
const WINDOWED_ANALYTICS_PLATFORMS = new Set(["pinterest"]);

function analyticsCacheSuffix(
  platform: string,
  platformPostId: string,
  window?: { since: Date; until: Date; timeZone?: string },
): string {
  if (!window || !WINDOWED_ANALYTICS_PLATFORMS.has(platform)) {
    return platformPostId;
  }
  const tz = window.timeZone ?? "UTC";
  return `${platformPostId}:${calendarDayKey(window.since, tz)}:${calendarDayKey(window.until, tz)}`;
}

/**
 * Everything the analytics core needs from a caller. The dashboard RPC passes
 * the session's active workspace; `/v1` passes the personal (main) pool.
 */
export type AnalyticsScope = {
  resourceUserId: string;
  workspaceId: string | null;
};

type PubRow = {
  publicationId: string;
  postId: string;
  platformPostId: string | null;
  platformPostUrl: string | null;
  publishedAt: Date | null;
  connectedAccountId: string | null;
  content: string | null;
  account: {
    id: string;
    platform: string;
    platformUserId: string;
    platformUsername: string | null;
    scopes: string | null;
    encryptedAccessToken: string;
    encryptedRefreshToken: string | null;
    platformAccountType: string | null;
  } | null;
};

async function loadPublishedPubs(opts: {
  resourceUserId: string;
  workspaceId: string | null;
  since: Date;
  until: Date;
  postId?: string;
  accountId?: string;
  limit?: number;
}): Promise<PubRow[]> {
  const live = livePlatformIds("analytics");
  if (!live.length) return [];
  const scope = {
    resourceUserId: opts.resourceUserId,
    workspaceId: opts.workspaceId,
  };
  const postFilter = postScopeCondition(scope);

  const rows = await db
    .select({
      publicationId: postPublications.id,
      postId: posts.id,
      platformPostId: postPublications.platformPostId,
      platformPostUrl: postPublications.platformPostUrl,
      publishedAt: postPublications.publishedAt,
      connectedAccountId: postPublications.connectedAccountId,
      content: posts.finalContent,
      accountId: connectedAccounts.id,
      platform: connectedAccounts.platform,
      platformUserId: connectedAccounts.platformUserId,
      platformUsername: connectedAccounts.platformUsername,
      scopes: connectedAccounts.scopes,
      encryptedAccessToken: connectedAccounts.encryptedAccessToken,
      encryptedRefreshToken: connectedAccounts.encryptedRefreshToken,
      platformAccountType: connectedAccounts.platformAccountType,
    })
    .from(postPublications)
    .innerJoin(posts, eq(postPublications.postId, posts.id))
    .innerJoin(
      connectedAccounts,
      eq(postPublications.connectedAccountId, connectedAccounts.id),
    )
    .where(
      and(
        postFilter,
        // Live metrics use the account's tokens: the account must still be in
        // this scope, not just the post (accounts move between workspaces and
        // owners; their old publications stay behind).
        connectionScopeCondition(scope),
        eq(postPublications.status, "published"),
        eq(connectedAccounts.isActive, true),
        opts.postId ? eq(posts.id, opts.postId) : undefined,
        opts.accountId
          ? eq(postPublications.connectedAccountId, opts.accountId)
          : undefined,
        inArray(connectedAccounts.platform, live),
        opts.postId
          ? undefined
          : and(
              isNotNull(postPublications.publishedAt),
              isNotNull(postPublications.platformPostId),
              gte(postPublications.publishedAt, opts.since),
              lte(postPublications.publishedAt, opts.until),
            ),
      ),
    )
    .orderBy(desc(postPublications.publishedAt))
    .limit(opts.limit ?? SAMPLE_LIMIT);

  return rows.map((r) => ({
    publicationId: r.publicationId,
    postId: r.postId,
    platformPostId: r.platformPostId,
    platformPostUrl: r.platformPostUrl,
    publishedAt: r.publishedAt,
    connectedAccountId: r.connectedAccountId,
    content: r.content,
    account: r.accountId
      ? {
          id: r.accountId,
          platform: r.platform!,
          platformUserId: r.platformUserId!,
          platformUsername: r.platformUsername,
          scopes: r.scopes,
          encryptedAccessToken: r.encryptedAccessToken!,
          encryptedRefreshToken: r.encryptedRefreshToken,
          platformAccountType: r.platformAccountType,
        }
      : null,
  }));
}

type MetricsWindow = { since: Date; until: Date; timeZone?: string };

function basePublicationMetrics(row: PubRow): PublicationMetrics {
  return {
    publicationId: row.publicationId,
    postId: row.postId,
    platform: row.account?.platform ?? "unknown",
    accountId: row.account?.id ?? row.connectedAccountId,
    accountLabel: row.account?.platformUsername ?? null,
    platformPostId: row.platformPostId,
    platformPostUrl: row.platformPostUrl,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    metrics: {},
    status: "ok",
  };
}

function skippedPublicationMetrics(row: PubRow): PublicationMetrics {
  return {
    ...basePublicationMetrics(row),
    status: "skipped",
    error: "Request budget exceeded - refresh for more metrics.",
  };
}

function cooldownPublicationMetrics(
  row: PubRow,
  e: PlatformApiCooldownError,
  missing: string[],
): PublicationMetrics {
  return {
    ...basePublicationMetrics(row),
    status: "error",
    error: e.message,
    missingScopes: missing.length ? missing : undefined,
  };
}

/** Pre-flight checks shared by the single and batched paths. */
function unfetchablePublicationMetrics(row: PubRow): PublicationMetrics | null {
  if (!row.platformPostId) {
    return {
      ...basePublicationMetrics(row),
      status: "no_platform_id",
      error: "Missing platform post id.",
    };
  }
  if (!row.account) {
    return {
      ...basePublicationMetrics(row),
      status: "error",
      error: "Connected account was removed.",
    };
  }
  return null;
}

/** Turn a platform result into the API row; persists a resolved TikTok id. */
async function publicationMetricsFromResult(
  row: PubRow,
  result: PlatformFetchResult,
  missing: string[],
): Promise<PublicationMetrics> {
  if (
    result.resolvedPlatformPostId &&
    result.resolvedPlatformPostId !== row.platformPostId
  ) {
    const stored = await persistResolvedPlatformPostId({
      publicationId: row.publicationId,
      connectedAccountId: row.account!.id,
      platformPostId: result.resolvedPlatformPostId,
    });
    if (!stored) {
      // Another publication of this account already owns that video, so
      // its numbers are not this post's. Keep the unresolved id.
      return {
        ...basePublicationMetrics(row),
        status: "error",
        error: "Could not tell which TikTok video belongs to this post yet.",
      };
    }
    row.platformPostId = result.resolvedPlatformPostId;
  }

  const missingScopes = result.missingScopes?.length
    ? result.missingScopes
    : missing.length && result.status === "scope_missing"
      ? missing
      : result.missingScopes;

  return {
    ...basePublicationMetrics(row),
    platformPostId: row.platformPostId,
    metrics: result.metrics,
    status: result.status,
    error: result.error,
    missingScopes,
  };
}

async function metricsForPub(
  row: PubRow,
  resolveAccess: AccountAccessResolver,
  window?: MetricsWindow,
  fresh = false,
): Promise<PublicationMetrics> {
  const unfetchable = unfetchablePublicationMetrics(row);
  if (unfetchable) return unfetchable;
  const account = row.account!;
  const platformPostId = row.platformPostId!;
  const missing = missingAnalyticsScopes(account.platform, account.scopes);

  try {
    let result: PlatformFetchResult;
    try {
      const cached = await withPlatformReadCache({
        platform: account.platform,
        accountId: account.id,
        kind: "analytics",
        suffix: analyticsCacheSuffix(account.platform, platformPostId, window),
        fresh,
        // Tokens only on a miss: a warm entry needs none, and resolving
        // (YouTube: two Google tokeninfo calls) would eat the live budget.
        fetch: async () => {
          const { accessToken, accessSecret } = await resolveAccess(account);
          return toCachedRead(await fetchPlatformPublicationMetrics({
            platform: account.platform,
            platformPostId,
            platformUserId: account.platformUserId,
            accessToken,
            accessSecret,
            scopes: account.scopes,
            platformAccountType: account.platformAccountType,
            since: window?.since,
            until: window?.until,
            timeZone: window?.timeZone,
            accountId: account.id,
            accountHandle: account.platformUsername,
            publishedAt: row.publishedAt,
            loadTikTokBackfillContext: () =>
              loadTikTokBackfillContext({
                connectedAccountId: account.id,
                publicationId: row.publicationId,
              }),
          }));
        },
      });
      result = fromCachedRead(cached.data);
    } catch (e) {
      if (e instanceof PlatformApiCooldownError) {
        return cooldownPublicationMetrics(row, e, missing);
      }
      throw e;
    }
    return await publicationMetricsFromResult(row, result, missing);
  } catch (e) {
    return {
      ...basePublicationMetrics(row),
      status: "error",
      error: e instanceof Error ? e.message : "Metrics fetch failed",
      missingScopes: missing.length ? missing : undefined,
    };
  }
}

/**
 * Metrics for every publication of ONE account on a batchable platform, with
 * one platform call for all cache misses (see `withPlatformBatchReadCache`).
 */
async function metricsForAccountBatch(
  rows: PubRow[],
  resolveAccess: AccountAccessResolver,
  window: MetricsWindow,
  fresh: boolean,
): Promise<PublicationMetrics[]> {
  const account = rows[0]!.account!;
  const missing = missingAnalyticsScopes(account.platform, account.scopes);
  const suffixOf = (row: PubRow) =>
    analyticsCacheSuffix(account.platform, row.platformPostId!, window);
  try {
    const postIdBySuffix = new Map(
      rows.map((row) => [suffixOf(row), row.platformPostId!] as const),
    );
    const reads = await withPlatformBatchReadCache<CachedAnalyticsRead>({
      platform: account.platform,
      accountId: account.id,
      kind: "analytics",
      suffixes: rows.map(suffixOf),
      fresh,
      fetchMany: async (suffixes) => {
        // Tokens only for the misses (see metricsForPub).
        const { accessToken, accessSecret } = await resolveAccess(account);
        const byPostId = await fetchPlatformPublicationMetricsBatch(
          {
            platform: account.platform,
            platformUserId: account.platformUserId,
            accessToken,
            accessSecret,
            scopes: account.scopes,
            platformAccountType: account.platformAccountType,
            since: window.since,
            until: window.until,
            timeZone: window.timeZone,
            accountId: account.id,
            accountHandle: account.platformUsername,
          },
          suffixes.map((suffix) => postIdBySuffix.get(suffix)!),
        );
        const bySuffix = new Map<string, CachedAnalyticsRead>();
        for (const suffix of suffixes) {
          const result = byPostId.get(postIdBySuffix.get(suffix)!);
          if (result) bySuffix.set(suffix, toCachedRead(result));
        }
        return bySuffix;
      },
    });
    return await Promise.all(
      rows.map(async (row) => {
        const item = reads.get(suffixOf(row));
        if (!item) {
          return {
            ...basePublicationMetrics(row),
            status: "error" as const,
            error: "Metrics fetch failed",
            missingScopes: missing.length ? missing : undefined,
          };
        }
        if (!item.ok) return cooldownPublicationMetrics(row, item.error, missing);
        return publicationMetricsFromResult(row, fromCachedRead(item.read.data), missing);
      }),
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : "Metrics fetch failed";
    return rows.map((row) => ({
      ...basePublicationMetrics(row),
      status: "error" as const,
      error: message,
      missingScopes: missing.length ? missing : undefined,
    }));
  }
}

/**
 * Fetch metrics for a page of publications inside the live request budget.
 * Batchable platforms (X, Bluesky, YouTube) are grouped per account into one
 * lookup; everything else goes per publication with bounded concurrency.
 * Result order matches `pubs`.
 */
async function collectPublicationMetrics(
  pubs: PubRow[],
  window: MetricsWindow,
  fresh: boolean,
  concurrency: number,
): Promise<{ results: PublicationMetrics[]; partial: boolean }> {
  const budget = createLiveRequestBudget();
  let partial = false;
  const resolveAccess = createAccountAccessResolver();
  const results: Array<PublicationMetrics | undefined> = new Array(pubs.length);
  const batches = new Map<string, number[]>();
  const singles: number[] = [];

  pubs.forEach((row, index) => {
    const unfetchable = unfetchablePublicationMetrics(row);
    if (unfetchable) {
      results[index] = unfetchable;
      return;
    }
    const platform = row.account!.platform;
    if (
      BATCH_METRIC_PLATFORMS.has(platform) &&
      !WINDOWED_ANALYTICS_PLATFORMS.has(platform)
    ) {
      const list = batches.get(row.account!.id) ?? [];
      list.push(index);
      batches.set(row.account!.id, list);
    } else {
      singles.push(index);
    }
  });

  for (const indexes of batches.values()) {
    if (budget.isExpired()) {
      partial = true;
      break;
    }
    const rows = indexes.map((i) => pubs[i]!);
    const metrics = await metricsForAccountBatch(rows, resolveAccess, window, fresh);
    indexes.forEach((pubIndex, i) => {
      results[pubIndex] = metrics[i];
    });
  }

  await mapPool(
    singles,
    concurrency,
    async (pubIndex) => {
      results[pubIndex] = await metricsForPub(pubs[pubIndex]!, resolveAccess, window, fresh);
    },
    {
      shouldContinue: () => {
        if (budget.isExpired()) {
          partial = true;
          return false;
        }
        return true;
      },
    },
  );

  return {
    results: pubs.map((row, i) => results[i] ?? skippedPublicationMetrics(row)),
    partial,
  };
}

function collectReconnectHints(
  pubs: PublicationMetrics[],
): AccountReconnectHint[] {
  const byId = new Map<string, AccountReconnectHint>();
  for (const p of pubs) {
    if (!p.accountId) continue;
    const scopes = reconnectScopesFromFetch(p);
    if (!scopes.length) continue;
    const existing = byId.get(p.accountId);
    if (existing) {
      const set = new Set([...existing.missingScopes, ...scopes]);
      existing.missingScopes = [...set];
    } else {
      byId.set(p.accountId, {
        accountId: p.accountId,
        platform: p.platform,
        username: p.accountLabel,
        missingScopes: [...scopes],
      });
    }
  }
  return [...byId.values()];
}

function buildSeries(
  pubs: PublicationMetrics[],
  since: Date,
  until: Date,
  timeZone: string,
): AnalyticsSeriesPoint[] {
  const byDay = new Map<string, AnalyticsSeriesPoint>();
  for (const p of pubs) {
    if (p.status !== "ok" && Object.keys(p.metrics).length === 0) continue;
    const day = p.publishedAt
      ? calendarDayKey(new Date(p.publishedAt), timeZone)
      : null;
    if (!day) continue;
    const cur = byDay.get(day) ?? {
      date: day,
      views: 0,
      likes: 0,
      comments: 0,
      shares: 0,
      engagement: 0,
    };
    cur.views += p.metrics.views ?? p.metrics.impressions ?? 0;
    cur.likes += p.metrics.likes ?? 0;
    cur.comments += p.metrics.comments ?? 0;
    cur.shares +=
      (p.metrics.shares ?? 0) + (p.metrics.reposts ?? 0) + (p.metrics.quotes ?? 0);
    cur.engagement += engagementTotal(p.metrics);
    byDay.set(day, cur);
  }
  // Zero-fill every day in the range so the chart draws a continuous line.
  // Advance by *calendar* days in the user's zone - `Date#setDate` would step
  // in server-local time and duplicate/skip a day across a DST boundary.
  let cursor = startOfZonedDay(since, timeZone);
  const endMs = until.getTime();
  const out: AnalyticsSeriesPoint[] = [];
  const seen = new Set<string>();
  while (cursor.getTime() <= endMs && out.length < MAX_SERIES_DAYS) {
    const key = calendarDayKey(cursor, timeZone);
    if (seen.has(key)) break;
    seen.add(key);
    out.push(
      byDay.get(key) ?? {
        date: key,
        views: 0,
        likes: 0,
        comments: 0,
        shares: 0,
        engagement: 0,
      },
    );
    const next = addZonedCalendarDays(cursor, 1, timeZone);
    if (next.getTime() <= cursor.getTime()) break;
    cursor = next;
  }
  return out;
}

function buildByPlatform(pubs: PublicationMetrics[]): PlatformBreakdownRow[] {
  const map = new Map<string, { metrics: MetricMap[]; postIds: Set<string> }>();
  for (const p of pubs) {
    if (p.status !== "ok") continue;
    if (!map.has(p.platform)) {
      map.set(p.platform, { metrics: [], postIds: new Set() });
    }
    const row = map.get(p.platform)!;
    row.metrics.push(p.metrics);
    row.postIds.add(p.postId);
  }
  return [...map.entries()]
    .map(([platform, v]) => ({
      platform,
      postCount: v.postIds.size,
      metrics: sumMetrics(v.metrics),
    }))
    .sort(
      (a, b) =>
        engagementTotal(b.metrics) + (b.metrics.views ?? 0) -
        (engagementTotal(a.metrics) + (a.metrics.views ?? 0)),
    );
}

function buildTopPosts(
  pubs: PublicationMetrics[],
  contentByPost: Map<string, string | null>,
): TopPostRow[] {
  const byPost = new Map<
    string,
    { metrics: MetricMap[]; platforms: Set<string>; publishedAt: string | null }
  >();
  for (const p of pubs) {
    if (p.status !== "ok") continue;
    const cur = byPost.get(p.postId) ?? {
      metrics: [],
      platforms: new Set<string>(),
      publishedAt: p.publishedAt,
    };
    cur.metrics.push(p.metrics);
    cur.platforms.add(p.platform);
    if (
      p.publishedAt &&
      (!cur.publishedAt || p.publishedAt < cur.publishedAt)
    ) {
      cur.publishedAt = p.publishedAt;
    }
    byPost.set(p.postId, cur);
  }
  return [...byPost.entries()]
    .map(([postId, v]) => {
      const metrics = sumMetrics(v.metrics);
      const raw = contentByPost.get(postId) ?? "";
      const snippet =
        raw.replace(/\s+/g, " ").trim().slice(0, 120) || "(No caption)";
      return {
        postId,
        snippet,
        publishedAt: v.publishedAt,
        metrics,
        platforms: [...v.platforms],
      };
    })
    .sort(
      (a, b) =>
        engagementTotal(b.metrics) + (b.metrics.views ?? 0) -
        (engagementTotal(a.metrics) + (a.metrics.views ?? 0)),
    );
}

export type AnalyticsOverviewInput = {
  range?: unknown;
  since?: unknown;
  until?: unknown;
  accountId?: unknown;
  fresh?: unknown;
};

/** Dashboard RPC entry point - resolves the session's active workspace. */
export async function getAnalyticsOverview(
  input: AnalyticsOverviewInput,
): Promise<AnalyticsOverview> {
  const ws = await requireWorkspaceSession("view_analytics");
  if (!ws.ok) throw rpcHttpError(ws.error, ws.statusCode);
  return analyticsOverviewForScope(ws.ctx, input);
}

/**
 * Core overview. Callers own authorization and pass the resolved scope, so
 * `/v1` (API keys - personal pool) and the dashboard RPC share one code path.
 */
export async function analyticsOverviewForScope(
  ctx: AnalyticsScope,
  input: AnalyticsOverviewInput,
): Promise<AnalyticsOverview> {
  const fresh = input.fresh === true;

  const timeZone = await getUserTimezone(ctx.resourceUserId);
  const window = parseDateWindow(input, timeZone);
  const { range, since, until } = window;

  const accountId =
    typeof input.accountId === "string" && input.accountId
      ? input.accountId
      : undefined;
  if (accountId) {
    const accounts = await listActiveConnectedAccounts(ctx);
    if (!accounts.some((a) => a.id === accountId)) {
      throw rpcHttpError("Account not found", 404);
    }
  }
  // The all-accounts view fans out across platforms, so it pages tighter than a
  // single-account view. Report the limit we actually used - the UI prints it.
  const effectiveLimit = accountId
    ? SAMPLE_LIMIT
    : Math.min(SAMPLE_LIMIT, ALL_ACCOUNTS_SAMPLE_LIMIT);
  const pubs = await loadPublishedPubs({
    resourceUserId: ctx.resourceUserId,
    workspaceId: ctx.workspaceId,
    since,
    until,
    accountId,
    limit: effectiveLimit,
  });

  const overviewConcurrency = accountId
    ? platformFetchConcurrency(
        pubs[0]?.account?.platform ?? "default",
        CONCURRENCY,
      )
    : 1;
  const { results, partial } = await collectPublicationMetrics(
    pubs,
    { since, until, timeZone },
    fresh,
    overviewConcurrency,
  );
  const contentByPost = new Map(
    pubs.map((p) => [p.postId, p.content] as const),
  );
  const okResults = results.filter((r) => r.status === "ok");
  const fetchOkAccounts = new Set(
    results
      .filter((r) => r.status === "ok" && r.accountId)
      .map((r) => r.accountId as string),
  );

  const accountRows = await listActiveConnectedAccounts(ctx);
  const scopedAccounts = accountId
    ? accountRows.filter((r) => r.id === accountId)
    : accountRows;
  const fromAccounts: AccountReconnectHint[] = scopedAccounts
    .filter((r) => isPlatformLive("analytics", r.platform))
    .filter((r) => !fetchOkAccounts.has(r.id))
    .map((r) => ({
      accountId: r.id,
      platform: r.platform,
      username: r.username,
      missingScopes: missingAnalyticsScopes(r.platform, r.scopes),
    }))
    .filter((a) => a.missingScopes.length > 0);

  return {
    range,
    since: since.toISOString(),
    until: until.toISOString(),
    timeZone,
    totals: sumMetrics(okResults.map((r) => r.metrics)),
    byPlatform: buildByPlatform(results),
    series: buildSeries(okResults, since, until, timeZone),
    topPosts: buildTopPosts(okResults, contentByPost),
    publications: results,
    accountsNeedingReconnect: mergeReconnectHints(
      fromAccounts,
      collectReconnectHints(results),
    ),
    fetchedAt: new Date().toISOString(),
    ...analyticsCoverage({
      publicationCount: pubs.length,
      limit: effectiveLimit,
      partial,
    }),
  };
}

export async function getPostAnalytics(
  input: { postId?: unknown; fresh?: unknown } | string,
): Promise<PostAnalyticsResult> {
  const ws = await requireWorkspaceSession("view_analytics");
  if (!ws.ok) throw rpcHttpError(ws.error, ws.statusCode);
  return postAnalyticsForScope(ws.ctx, input);
}

/** Core per-post analytics. See `analyticsOverviewForScope` for the scope contract. */
export async function postAnalyticsForScope(
  ctx: AnalyticsScope,
  input: { postId?: unknown; fresh?: unknown } | string,
): Promise<PostAnalyticsResult> {
  const postId =
    typeof input === "string"
      ? input
      : typeof input?.postId === "string"
        ? input.postId
        : "";
  // Same contract as the overview: only an explicit `true` bypasses the cache.
  const fresh = typeof input === "object" && input?.fresh === true;
  if (!postId) {
    throw rpcHttpError("postId required", 400);
  }
  // A non-uuid id would reach Postgres as a 22P02 cast error (500).
  if (!UUID_RE.test(postId)) {
    throw rpcHttpError("postId must be a valid post id", 400);
  }

  const timeZone = await getUserTimezone(ctx.resourceUserId);
  const until = new Date();
  const since = new Date(0);
  const pubs = await loadPublishedPubs({
    resourceUserId: ctx.resourceUserId,
    workspaceId: ctx.workspaceId,
    since,
    until,
    postId,
    limit: 50,
  });

  if (pubs.length === 0) {
    const post = await db.query.posts.findFirst({
      where: and(eq(posts.id, postId), postScopeCondition(ctx)),
      columns: { id: true },
    });
    if (!post) throw rpcHttpError("Post not found", 404);
  }

  const { results, partial } = await collectPublicationMetrics(
    pubs,
    { since, until, timeZone },
    fresh,
    Math.min(CONCURRENCY, 2),
  );
  const okResults = results.filter((r) => r.status === "ok");
  const fetchOkAccounts = new Set(
    results
      .filter((r) => r.status === "ok" && r.accountId)
      .map((r) => r.accountId as string),
  );
  const accountRows = await listActiveConnectedAccounts(ctx);
  const pubAccountIds = new Set(
    pubs
      .map((p) => p.connectedAccountId ?? p.account?.id)
      .filter((id): id is string => Boolean(id)),
  );
  const fromAccounts: AccountReconnectHint[] = accountRows
    .filter(
      (r) => pubAccountIds.has(r.id) && isPlatformLive("analytics", r.platform),
    )
    .filter((r) => !fetchOkAccounts.has(r.id))
    .map((r) => ({
      accountId: r.id,
      platform: r.platform,
      username: r.username,
      missingScopes: missingAnalyticsScopes(r.platform, r.scopes),
    }))
    .filter((a) => a.missingScopes.length > 0);
  return {
    postId,
    publications: results,
    totals: sumMetrics(okResults.map((r) => r.metrics)),
    accountsNeedingReconnect: mergeReconnectHints(
      fromAccounts,
      collectReconnectHints(results),
    ),
    fetchedAt: new Date().toISOString(),
    partial,
  };
}

function mergeReconnectHints(
  ...lists: AccountReconnectHint[][]
): AccountReconnectHint[] {
  const byId = new Map<string, AccountReconnectHint>();
  for (const list of lists) {
    for (const h of list) {
      const existing = byId.get(h.accountId);
      if (existing) {
        existing.missingScopes = [
          ...new Set([...existing.missingScopes, ...h.missingScopes]),
        ];
      } else {
        byId.set(h.accountId, { ...h, missingScopes: [...h.missingScopes] });
      }
    }
  }
  return [...byId.values()];
}

/** Connected accounts list for analytics filter chips. */
export type AnalyticsAccountRow = {
  id: string;
  platform: string;
  username: string | null;
  profileImageUrl: string | null;
  missingScopes: string[];
};

export async function listAnalyticsAccounts(): Promise<AnalyticsAccountRow[]> {
  const ws = await requireWorkspaceSession("view_analytics");
  if (!ws.ok) throw rpcHttpError(ws.error, ws.statusCode);
  return analyticsAccountsForScope(ws.ctx);
}

/** Core account list. See `analyticsOverviewForScope` for the scope contract. */
export async function analyticsAccountsForScope(
  ctx: AnalyticsScope,
): Promise<AnalyticsAccountRow[]> {
  const rows = await listActiveConnectedAccounts(ctx);

  return rows
    .filter((r) => isPlatformLive("analytics", r.platform))
    .map((r) => ({
      id: r.id,
      platform: r.platform,
      username: r.username,
      profileImageUrl: r.profileImageUrl,
      missingScopes: missingAnalyticsScopes(r.platform, r.scopes),
    }));
}
