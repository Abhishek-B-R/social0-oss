/**
 * Live per-publication metrics from each platform.
 * Failures degrade to status + error, except a platform throttle: that throws
 * so `withPlatformReadCache` sets a cooldown and serves the saved copy.
 */

import { TwitterApi } from "twitter-api-v2";
import { env } from "../env.js";
import { jsonGet } from "../http-json.js";
import {
  graphApiError,
  isGraphObjectGone,
  isGraphPermissionError,
  throwIfGraphRateLimited,
  type GraphApiError,
} from "../graph-api-errors.js";
import {
  rethrowIfRateLimited,
  throwIfHttpRateLimited,
  throwIfPlatformRateLimited,
} from "../platform-rate-limit.js";
import { calendarDayKey } from "../date-window.js";
import {
  expiredTokenMessage,
  isPlatformAuthError,
  TOKEN_EXPIRED_MARKER,
} from "../platform-auth-errors.js";
import { blueskySession, blueskySessionAfter401 } from "../inbox/bluesky-session.js";
import {
  PLATFORM_FETCH_TIMEOUT_MS,
  raceTimeout,
} from "../live-request-budget.js";
import type { MetricMap } from "./types.js";
import {
  firstTikTokPublicVideoId,
  isTikTokApiOk,
  isTikTokVideoId,
  parseTikTokJson,
  pickTikTokVideoByPublishTime,
  TIKTOK_DEAD_PUBLISH_ID_CODES,
  TIKTOK_PUBLISH_MATCH_TOLERANCE_MS,
  tiktokPublishIdFromStored,
  type TikTokPublishMatchOptions,
} from "../tiktok-post-id.js";

/** What the TikTok publish-time backfill must know about the account's other publications. */
export type TikTokBackfillContext = Pick<
  TikTokPublishMatchOptions,
  "claimedVideoIds" | "rivalPublishedAt"
>;

export type PlatformFetchInput = {
  platform: string;
  platformPostId: string;
  platformUserId: string;
  accessToken: string;
  accessSecret?: string | null;
  /** Granted OAuth scopes string from connected_accounts.scopes */
  scopes?: string | null;
  platformAccountType?: string | null;
  since?: Date;
  until?: Date;
  timeZone?: string;
  accountId?: string;
  accountHandle?: string | null;
  /** When the publication went live; lets TikTok backfill a lost publish id. */
  publishedAt?: Date | null;
  /**
   * Loads the account's claimed video ids and unresolved publications. Only
   * called when a dead TikTok publish id forces a backfill; without it the
   * backfill is skipped, since a match could not be checked against them.
   */
  loadTikTokBackfillContext?: () => Promise<TikTokBackfillContext>;
};

export type PlatformFetchResult = {
  metrics: MetricMap;
  status: "ok" | "scope_missing" | "unsupported" | "error";
  error?: string;
  missingScopes?: string[];
  /** When a publish_id was resolved to a real platform id (TikTok). */
  resolvedPlatformPostId?: string;
};

function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
    return Number(v);
  }
  return undefined;
}

function setMetric(
  metrics: MetricMap,
  key: keyof MetricMap,
  value: number | undefined,
): void {
  if (value != null) metrics[key] = value;
}

function hasDefinedMetrics(metrics: MetricMap): boolean {
  return Object.values(metrics).some((v) => v != null);
}

function pick(...vals: Array<number | undefined>): number | undefined {
  for (const v of vals) {
    if (typeof v === "number") return v;
  }
  return undefined;
}

/**
 * API versions used by analytics reads: one place to bump. Graph v21.0 is the
 * version the metric names below (post_media_view, views) were verified against;
 * Meta auto-upgrades expired versions, so bump only after re-checking metrics.
 */
export const GRAPH_API_VERSION = "v21.0";
// LinkedIn retires versions after about a year ("NONEXISTENT_VERSION", 426); 202611 checked live 2026-12-06.
export const LINKEDIN_API_VERSION = "202611";

/** Dead-token result: rides the existing reconnect path (see platform-auth-errors.ts). */
function expiredResult(platformLabel: string): PlatformFetchResult {
  return scopeError([TOKEN_EXPIRED_MARKER], expiredTokenMessage(platformLabel));
}

type InsightRow = { name?: string; values?: Array<{ value?: number }> };

/**
 * Graph insights for several metrics. One invalid metric name fails the whole
 * call ("... is not a valid insights metric"), so on that error only, retry
 * each metric alone and report which ones failed. Any other error is returned
 * for the caller to classify. Throws on a platform throttle.
 */
async function graphInsights(
  platform: string,
  baseUrl: string,
  metricNames: string[],
  accessToken: string,
): Promise<{ rows: InsightRow[]; failed: string[]; err: GraphApiError | null; status: number }> {
  const call = (metric: string) =>
    jsonGet(
      `${baseUrl}/insights?metric=${metric}&access_token=${encodeURIComponent(accessToken)}`,
    );
  const combined = await call(metricNames.join(","));
  if (combined.ok) {
    const rows = (combined.data as { data?: InsightRow[] })?.data ?? [];
    return { rows, failed: [], err: null, status: combined.status };
  }
  const err = graphApiError(combined.data, "");
  throwIfGraphRateLimited(platform, err, combined.status);
  if (metricNames.length < 2 || !/valid insights metric/i.test(err.message)) {
    return { rows: [], failed: [], err, status: combined.status };
  }
  const rows: InsightRow[] = [];
  const failed: string[] = [];
  for (const metric of metricNames) {
    const one = await call(metric);
    if (one.ok) {
      rows.push(...((one.data as { data?: InsightRow[] })?.data ?? []));
      continue;
    }
    const oneErr = graphApiError(one.data, "");
    throwIfGraphRateLimited(platform, oneErr, one.status);
    if (!/valid insights metric/i.test(oneErr.message)) {
      return { rows, failed, err: oneErr, status: one.status };
    }
    failed.push(metric);
  }
  return { rows, failed, err: null, status: combined.status };
}

function partialInsightsNote(failed: string[]): string | undefined {
  return failed.length
    ? `Some insights are unavailable for this post (${failed.join(", ")}).`
    : undefined;
}

function scopeError(
  missingScopes: string[],
  message: string,
): PlatformFetchResult {
  return {
    metrics: {},
    status: "scope_missing",
    error: message,
    missingScopes,
  };
}

function errResult(message: string): PlatformFetchResult {
  return { metrics: {}, status: "error", error: message };
}

/** A post deleted on the platform: an error, never a reconnect prompt. */
const GONE_POST_MESSAGE = "Post is no longer available on the platform.";

/** Final "no metrics" error for a Graph post: gone posts get plain copy. */
function graphNoMetricsError(err: GraphApiError | null, fallback: string): PlatformFetchResult {
  if (err && isGraphObjectGone(err)) return errResult(GONE_POST_MESSAGE);
  return errResult(err?.message ?? fallback);
}

/**
 * Platforms whose metrics endpoint looks up many posts in one call. The
 * analytics service routes these through `fetchPlatformPublicationMetricsBatch`
 * so an account's whole page costs one platform request instead of one per post.
 */
export const BATCH_METRIC_PLATFORMS: ReadonlySet<string> = new Set([
  "twitter_x",
  "bluesky",
  "youtube",
]);

/** Ids per request each batch endpoint accepts. */
const X_TWEETS_LOOKUP_MAX = 100;
const BLUESKY_GET_POSTS_MAX = 25;
const YOUTUBE_VIDEOS_LIST_MAX = 50;

export type PlatformBatchFetchInput = Omit<
  PlatformFetchInput,
  "platformPostId" | "publishedAt"
>;

function chunked<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function fillAll(
  out: Map<string, PlatformFetchResult>,
  ids: string[],
  result: PlatformFetchResult,
): void {
  for (const id of ids) out.set(id, result);
}

async function fetchTwitterBatch(
  input: PlatformBatchFetchInput,
  ids: string[],
): Promise<Map<string, PlatformFetchResult>> {
  const out = new Map<string, PlatformFetchResult>();
  const appKey = env.TWITTER_CONSUMER_KEY;
  const appSecret = env.TWITTER_CONSUMER_SECRET;
  if (!appKey || !appSecret || !input.accessSecret) {
    fillAll(
      out,
      ids,
      errResult("Twitter credentials incomplete. Reconnect the X account."),
    );
    return out;
  }
  const client = new TwitterApi({
    appKey,
    appSecret,
    accessToken: input.accessToken,
    accessSecret: input.accessSecret,
  });
  for (const chunk of chunked(ids, X_TWEETS_LOOKUP_MAX)) {
    try {
      const res = await raceTimeout(
        client.v2.tweets(chunk, { "tweet.fields": ["public_metrics"] }),
        PLATFORM_FETCH_TIMEOUT_MS,
        "X metrics",
      );
      const byId = new Map((res.data ?? []).map((t) => [t.id, t] as const));
      for (const id of chunk) {
        const m = byId.get(id)?.public_metrics;
        out.set(
          id,
          m
            ? {
                status: "ok",
                metrics: {
                  likes: m.like_count,
                  reposts: m.retweet_count,
                  comments: m.reply_count,
                  quotes: m.quote_count,
                  impressions: m.impression_count,
                  views: m.impression_count,
                },
              }
            : errResult("Post not found or no longer visible on X."),
        );
      }
    } catch (e) {
      rethrowIfRateLimited(e);
      if (isPlatformAuthError(e)) {
        fillAll(
          out,
          chunk,
          scopeError([TOKEN_EXPIRED_MARKER], expiredTokenMessage("X")),
        );
        continue;
      }
      fillAll(
        out,
        chunk,
        errResult(e instanceof Error ? e.message : "Twitter metrics failed"),
      );
    }
  }
  return out;
}

async function fetchYouTubeBatch(
  input: PlatformBatchFetchInput,
  ids: string[],
): Promise<Map<string, PlatformFetchResult>> {
  const out = new Map<string, PlatformFetchResult>();
  for (const chunk of chunked(ids, YOUTUBE_VIDEOS_LIST_MAX)) {
    // youtube.readonly (already requested) is enough for video statistics.
    const url = new URL("https://www.googleapis.com/youtube/v3/videos");
    url.searchParams.set("part", "statistics");
    url.searchParams.set("id", chunk.join(","));
    url.searchParams.set("maxResults", String(chunk.length));
    const ytRes = await jsonGet(url.toString(), {
      Authorization: `Bearer ${input.accessToken}`,
    });
    throwIfPlatformRateLimited("youtube", ytRes, { youtube: true });
    const { ok, status, data } = ytRes;
    if (!ok) {
      const msg =
        (data as { error?: { message?: string } })?.error?.message ??
        "YouTube videos.list failed";
      let result: PlatformFetchResult;
      if (/insufficient|scope|permission/i.test(msg)) {
        result = scopeError(
          ["https://www.googleapis.com/auth/youtube.readonly"],
          msg,
        );
      } else if (isPlatformAuthError(msg, status)) {
        result = scopeError([TOKEN_EXPIRED_MARKER], expiredTokenMessage("YouTube"));
      } else {
        result = errResult(msg);
      }
      fillAll(out, chunk, result);
      continue;
    }
    const items =
      (data as { items?: Array<{ id?: string; statistics?: Record<string, string> }> })
        ?.items ?? [];
    const byId = new Map(
      items.filter((i) => i.id).map((i) => [i.id as string, i] as const),
    );
    for (const id of chunk) {
      const s = byId.get(id)?.statistics;
      out.set(
        id,
        s
          ? {
              status: "ok",
              metrics: {
                views: num(s.viewCount),
                likes: num(s.likeCount),
                comments: num(s.commentCount),
              },
            }
          : errResult("Video not found or no statistics."),
      );
    }
  }
  return out;
}

type BskyPostView = {
  uri?: string;
  likeCount?: number;
  repostCount?: number;
  replyCount?: number;
  quoteCount?: number;
};

async function fetchBlueskyBatch(
  input: PlatformBatchFetchInput,
  ids: string[],
): Promise<Map<string, PlatformFetchResult>> {
  const out = new Map<string, PlatformFetchResult>();
  const handle = input.accountHandle?.replace(/^@/, "") ?? "";
  if (!input.accountId || !handle || !input.accessSecret) {
    fillAll(
      out,
      ids,
      errResult("Bluesky credentials incomplete. Reconnect the account."),
    );
    return out;
  }
  let session = await blueskySession(input.accountId, handle, input.accessSecret);
  if (!session) {
    fillAll(out, ids, errResult("Bluesky login failed. Reconnect the account."));
    return out;
  }
  for (const chunk of chunked(ids, BLUESKY_GET_POSTS_MAX)) {
    const url = new URL("https://bsky.social/xrpc/app.bsky.feed.getPosts");
    for (const uri of chunk) url.searchParams.append("uris", uri);
    let read = await jsonGet(url.toString(), {
      Authorization: `Bearer ${session.accessJwt}`,
    });
    throwIfPlatformRateLimited("bluesky", read);
    if (read.status === 401) {
      session = await blueskySessionAfter401(
        input.accountId,
        handle,
        input.accessSecret,
      );
      if (!session) {
        fillAll(
          out,
          ids.filter((id) => !out.has(id)),
          errResult("Bluesky login failed. Reconnect the account."),
        );
        return out;
      }
      read = await jsonGet(url.toString(), {
        Authorization: `Bearer ${session.accessJwt}`,
      });
      throwIfPlatformRateLimited("bluesky", read);
    }
    if (!read.ok) {
      fillAll(
        out,
        chunk,
        errResult(
          (read.data as { message?: string })?.message ?? "Bluesky getPosts failed",
        ),
      );
      continue;
    }
    const posts = (read.data as { posts?: BskyPostView[] })?.posts ?? [];
    const byUri = new Map(
      posts.filter((p) => p.uri).map((p) => [p.uri as string, p] as const),
    );
    for (const id of chunk) {
      const post = byUri.get(id);
      out.set(
        id,
        post
          ? {
              status: "ok",
              metrics: {
                likes: num(post.likeCount),
                reposts: num(post.repostCount),
                comments: num(post.replyCount),
                quotes: num(post.quoteCount),
              },
            }
          : errResult("Bluesky post not found."),
      );
    }
  }
  return out;
}

/**
 * Metrics for many posts of ONE account in as few platform calls as the API
 * allows. Returns an entry for every requested id. Throws on a platform 429
 * so the cache layer can cool down and serve stale values.
 */
export async function fetchPlatformPublicationMetricsBatch(
  input: PlatformBatchFetchInput,
  platformPostIds: string[],
): Promise<Map<string, PlatformFetchResult>> {
  const ids = [...new Set(platformPostIds.filter(Boolean))];
  if (!ids.length) return new Map();
  switch (input.platform) {
    case "twitter_x":
      return fetchTwitterBatch(input, ids);
    case "youtube":
      return fetchYouTubeBatch(input, ids);
    case "bluesky":
      return fetchBlueskyBatch(input, ids);
    default:
      throw new Error(`Batch metrics not supported for ${input.platform}`);
  }
}

async function fetchViaBatch(
  input: PlatformFetchInput,
): Promise<PlatformFetchResult> {
  const results = await fetchPlatformPublicationMetricsBatch(input, [
    input.platformPostId,
  ]);
  return results.get(input.platformPostId) ?? errResult("Metrics fetch failed");
}

async function facebookInsightsId(
  storedId: string,
  pageId: string,
  accessToken: string,
): Promise<string> {
  if (storedId.includes("_")) return storedId;
  const url = `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(storedId)}?fields=page_story_id&access_token=${encodeURIComponent(accessToken)}`;
  const { ok, data } = await jsonGet(url);
  const story = (data as { page_story_id?: string } | undefined)?.page_story_id;
  if (ok && story) return story;
  return pageId ? `${pageId}_${storedId}` : storedId;
}

async function fetchFacebook(
  input: PlatformFetchInput,
): Promise<PlatformFetchResult> {
  const insightId = await facebookInsightsId(
    input.platformPostId,
    input.platformUserId,
    input.accessToken,
  );
  const id = encodeURIComponent(insightId);
  const base = `https://graph.facebook.com/${GRAPH_API_VERSION}/${id}`;
  const fieldsUrl = `${base}?fields=shares,likes.summary(true),comments.summary(true)&access_token=${encodeURIComponent(input.accessToken)}`;
  const fields = await jsonGet(fieldsUrl);
  const fieldsErr = fields.ok
    ? null
    : graphApiError(fields.data, "No Facebook metrics available.");
  if (fieldsErr) throwIfGraphRateLimited("facebook", fieldsErr, fields.status);
  if (!fields.ok && isPlatformAuthError(fields.data, fields.status)) {
    return expiredResult("Facebook");
  }
  const metrics: MetricMap = {};
  if (fields.ok) {
    const d = fields.data as {
      shares?: { count?: number };
      likes?: { summary?: { total_count?: number } };
      comments?: { summary?: { total_count?: number } };
    };
    setMetric(metrics, "shares", num(d.shares?.count));
    setMetric(metrics, "likes", num(d.likes?.summary?.total_count));
    setMetric(metrics, "comments", num(d.comments?.summary?.total_count));
  }

  // post_impressions* deprecated Nov 2025; use post_media_view (+ clicks when available).
  const insights = await graphInsights(
    "facebook",
    base,
    ["post_media_view", "post_clicks"],
    input.accessToken,
  );
  for (const row of insights.rows) {
    const v = num(row.values?.[0]?.value);
    if (v == null) continue;
    if (row.name === "post_media_view") {
      metrics.impressions = v;
      metrics.views = pick(metrics.views, v);
    } else if (row.name === "post_clicks") {
      metrics.clicks = v;
    }
  }
  const note = partialInsightsNote(insights.failed);
  if (insights.err) {
    const insightsErr = insights.err;
    const msg = insightsErr.message;
    if (isPlatformAuthError({ error: insightsErr }, insights.status)) {
      return expiredResult("Facebook");
    }
    // A post deleted on Facebook (Graph code 100 / subcode 33 says
    // "...cannot be loaded due to missing permissions..." for those too) is
    // not a missing-scope problem.
    if (isGraphObjectGone(insightsErr)) {
      // keep likes/comments/shares from the fields call
    } else if (isGraphPermissionError(insightsErr, /read_insights/i)) {
      // Still return engagement if we got likes/comments
      if (Object.keys(metrics).length > 0 && hasDefinedMetrics(metrics)) {
        return {
          status: "ok",
          metrics,
          error: "Insights limited - reconnect with read_insights for full Page insights.",
          missingScopes: ["read_insights"],
        };
      }
      return scopeError(["read_insights"], msg || "Facebook insights require read_insights.");
    }
  }

  if (!hasDefinedMetrics(metrics)) {
    return graphNoMetricsError(fieldsErr, "No Facebook metrics available.");
  }
  return note ? { status: "ok", metrics, error: note } : { status: "ok", metrics };
}

async function fetchInstagram(
  input: PlatformFetchInput,
): Promise<PlatformFetchResult> {
  const id = encodeURIComponent(input.platformPostId);
  const base = `https://graph.instagram.com/${GRAPH_API_VERSION}/${id}`;
  const mediaUrl = `${base}?fields=like_count,comments_count,media_type,timestamp&access_token=${encodeURIComponent(input.accessToken)}`;
  const media = await jsonGet(mediaUrl);
  const mediaErr = media.ok
    ? null
    : graphApiError(media.data, "No Instagram metrics available.");
  if (mediaErr) throwIfGraphRateLimited("instagram", mediaErr, media.status);
  if (!media.ok && isPlatformAuthError(media.data, media.status)) {
    return expiredResult("Instagram");
  }
  const metrics: MetricMap = {};
  if (media.ok) {
    const d = media.data as {
      like_count?: number;
      comments_count?: number;
    };
    setMetric(metrics, "likes", num(d.like_count));
    setMetric(metrics, "comments", num(d.comments_count));
  }

  const insights = await graphInsights(
    "instagram",
    base,
    ["views", "reach", "saved", "shares"],
    input.accessToken,
  );
  for (const row of insights.rows) {
    const v = num(row.values?.[0]?.value);
    if (v == null) continue;
    if (row.name === "views") metrics.views = v;
    else if (row.name === "reach") metrics.reach = v;
    else if (row.name === "saved") metrics.saves = v;
    else if (row.name === "shares") metrics.shares = v;
  }
  const note = partialInsightsNote(insights.failed);
  if (insights.err) {
    const insightsErr = insights.err;
    const msg = insightsErr.message;
    if (isPlatformAuthError({ error: insightsErr }, insights.status)) {
      return expiredResult("Instagram");
    }
    if (
      !isGraphObjectGone(insightsErr) &&
      isGraphPermissionError(insightsErr, /manage_insights/i)
    ) {
      if (Object.keys(metrics).length > 0 && hasDefinedMetrics(metrics)) {
        return {
          status: "ok",
          metrics,
          error:
            "Reconnect Instagram with instagram_business_manage_insights for views/reach.",
          missingScopes: ["instagram_business_manage_insights"],
        };
      }
      return scopeError(
        ["instagram_business_manage_insights"],
        msg || "Instagram insights scope required.",
      );
    }
  }

  if (!hasDefinedMetrics(metrics)) {
    return graphNoMetricsError(mediaErr, "No Instagram metrics available.");
  }
  return note ? { status: "ok", metrics, error: note } : { status: "ok", metrics };
}

async function fetchThreads(
  input: PlatformFetchInput,
): Promise<PlatformFetchResult> {
  const id = encodeURIComponent(input.platformPostId);
  const url = `https://graph.threads.net/v1.0/${id}/insights?metric=views,likes,replies,reposts,quotes&access_token=${encodeURIComponent(input.accessToken)}`;
  const { ok, data, status } = await jsonGet(url);
  if (!ok) {
    const gErr = graphApiError(data, "Threads insights failed");
    throwIfGraphRateLimited("threads", gErr, status);
    if (isPlatformAuthError(data, status)) return expiredResult("Threads");
    if (isGraphObjectGone(gErr)) return errResult(GONE_POST_MESSAGE);
    if (isGraphPermissionError(gErr, /manage_insights/i)) {
      return scopeError(["threads_manage_insights"], gErr.message);
    }
    return errResult(gErr.message);
  }
  const metrics: MetricMap = {};
  const rows = (data as { data?: Array<{ name?: string; values?: Array<{ value?: number }> }> })
    ?.data;
  for (const row of rows ?? []) {
    const v = num(row.values?.[0]?.value);
    if (v == null) continue;
    if (row.name === "views") metrics.views = v;
    else if (row.name === "likes") metrics.likes = v;
    else if (row.name === "replies") metrics.comments = v;
    else if (row.name === "reposts") metrics.reposts = v;
    else if (row.name === "quotes") metrics.quotes = v;
  }
  if (!hasDefinedMetrics(metrics)) {
    return errResult("No Threads insights returned.");
  }
  return { status: "ok", metrics };
}

/** video.list pages are small; three covers weeks of posting for most accounts. */
const TIKTOK_VIDEO_LIST_PAGES = 3;
const TIKTOK_VIDEO_LIST_PAGE_SIZE = 20;

/**
 * Find the public video for a publication by its publish time.
 *
 * TikTok publish ids are short-lived: once `publish/status/fetch` answers
 * `invalid_publish_id` the stored `ttpub:` id can never resolve, and every
 * analytics read failed the same way forever. The `video.list` scope the
 * metrics call already needs lists the account's videos with `create_time`,
 * so match the one video near when we published. Every page that can hold a
 * candidate is read before picking, because the match must be unique (see
 * pickTikTokVideoByPublishTime). The caller persists the match, after which
 * reads go straight to `video.query`.
 */
async function backfillTikTokVideoId(
  accessToken: string,
  publishedAt: Date,
  context: TikTokBackfillContext,
): Promise<{ videoId: string } | { error: string } | null> {
  const windowStartMs = publishedAt.getTime() - TIKTOK_PUBLISH_MATCH_TOLERANCE_MS;
  const videos: Array<{ id?: unknown; create_time?: unknown }> = [];
  let cursor: number | undefined;
  for (let page = 0; page < TIKTOK_VIDEO_LIST_PAGES; page++) {
    const res = await fetch(
      "https://open.tiktokapis.com/v2/video/list/?fields=id,create_time",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json; charset=UTF-8",
        },
        body: JSON.stringify({
          max_count: TIKTOK_VIDEO_LIST_PAGE_SIZE,
          ...(cursor != null ? { cursor } : {}),
        }),
        signal: AbortSignal.timeout(PLATFORM_FETCH_TIMEOUT_MS),
      },
    );
    const text = await res.text();
    let data: {
      data?: {
        videos?: Array<{ id?: unknown; create_time?: unknown }>;
        cursor?: unknown;
        has_more?: unknown;
      };
      error?: { code?: string; message?: string };
    } = {};
    try {
      data = parseTikTokJson(text) as typeof data;
    } catch {
      return { error: "TikTok video.list returned invalid JSON" };
    }
    if (!isTikTokApiOk(data, res.ok)) {
      return {
        error:
          data.error?.message ??
          `TikTok video.list failed (${data.error?.code ?? res.status})`,
      };
    }
    const pageVideos = data.data?.videos ?? [];
    videos.push(...pageVideos);
    // Pages are newest-first: once a page reaches past the start of the
    // match window, later pages cannot hold a candidate.
    const oldest = pageVideos.reduce<number | null>((acc, v) => {
      const t = typeof v.create_time === "number" ? v.create_time : Number(v.create_time);
      if (!Number.isFinite(t)) return acc;
      return acc == null ? t : Math.min(acc, t);
    }, null);
    if (oldest != null && oldest * 1000 < windowStartMs) break;
    if (data.data?.has_more !== true) break;
    const next = Number(data.data?.cursor);
    if (!Number.isFinite(next)) break;
    cursor = next;
  }
  const match = pickTikTokVideoByPublishTime(videos, publishedAt, context);
  return match ? { videoId: match } : null;
}

async function resolveTikTokVideoId(
  input: PlatformFetchInput,
): Promise<{ videoId: string } | { pending: true } | { error: string }> {
  const storedId = input.platformPostId;
  if (isTikTokVideoId(storedId)) return { videoId: storedId };
  const direct = await resolveTikTokVideoIdFromPublishStatus(
    storedId,
    input.accessToken,
  );
  if (!("deadPublishId" in direct)) return direct;
  // The publish id is gone for good, so publish-status can never answer.
  // Fall back to matching the account's videos by publish time. A pending,
  // private, or failed publish never gets here: its video may not be listed
  // yet, and the nearest listed video would belong to another post.
  const publishedAt = input.publishedAt;
  if (
    publishedAt &&
    Number.isFinite(publishedAt.getTime()) &&
    input.loadTikTokBackfillContext
  ) {
    const context = await input.loadTikTokBackfillContext();
    const backfilled = await backfillTikTokVideoId(
      input.accessToken,
      publishedAt,
      context,
    );
    if (backfilled && "videoId" in backfilled) return backfilled;
  }
  return { error: direct.error };
}

async function resolveTikTokVideoIdFromPublishStatus(
  storedId: string,
  accessToken: string,
): Promise<
  | { videoId: string }
  | { pending: true }
  | { error: string }
  | { error: string; deadPublishId: true }
> {
  const publishId = tiktokPublishIdFromStored(storedId);
  if (!publishId) {
    return {
      error: "No TikTok publish id is stored for this post.",
      deadPublishId: true,
    };
  }
  const res = await fetch(
    "https://open.tiktokapis.com/v2/post/publish/status/fetch/",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify({ publish_id: publishId }),
      signal: AbortSignal.timeout(PLATFORM_FETCH_TIMEOUT_MS),
    },
  );
  const text = await res.text();
  let data: {
    data?: { publicaly_available_post_id?: unknown };
    error?: { code?: string; message?: string };
  } = {};
  try {
    data = parseTikTokJson(text) as typeof data;
  } catch {
    return { error: "TikTok publish status returned invalid JSON" };
  }
  if (!isTikTokApiOk(data, res.ok)) {
    const code = data.error?.code ? ` (${data.error.code})` : "";
    const error =
      data.error?.message ??
      `TikTok publish status failed${code || ` (${res.status})`}`;
    return TIKTOK_DEAD_PUBLISH_ID_CODES.has(data.error?.code ?? "")
      ? { error, deadPublishId: true }
      : { error };
  }
  const videoId = firstTikTokPublicVideoId(data.data?.publicaly_available_post_id);
  if (!videoId) return { pending: true };
  return { videoId };
}

async function fetchTikTok(
  input: PlatformFetchInput,
): Promise<PlatformFetchResult> {
  const resolved = await resolveTikTokVideoId(input);
  if ("error" in resolved) {
    return isPlatformAuthError(resolved.error)
      ? expiredResult("TikTok")
      : errResult(resolved.error);
  }
  if ("pending" in resolved) {
    return {
      metrics: {},
      status: "error",
      error:
        "TikTok has not issued a public video id yet. Sandbox and private posts often stay in inbox until the app is approved and the post is public.",
    };
  }
  const videoId = resolved.videoId;

  const url =
    "https://open.tiktokapis.com/v2/video/query/?fields=id,like_count,comment_count,share_count,view_count";
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      filters: { video_ids: [videoId] },
    }),
    signal: AbortSignal.timeout(PLATFORM_FETCH_TIMEOUT_MS),
  });
  const text = await res.text();
  let data: {
    error?: { code?: string; message?: string };
    data?: { videos?: Array<Record<string, unknown>> };
  } = {};
  try {
    data = parseTikTokJson(text) as typeof data;
  } catch {
    return errResult("TikTok video.query returned invalid JSON");
  }
  if (!isTikTokApiOk(data, res.ok)) {
    const msg = data.error?.message ?? "TikTok video.query failed";
    throwIfHttpRateLimited("tiktok", res.status, msg);
    if (isPlatformAuthError(data, res.status)) return expiredResult("TikTok");
    if (/scope|permission|video\.list/i.test(msg) || data.error?.code === "scope_not_authorized") {
      return scopeError(["video.list"], msg);
    }
    return errResult(msg);
  }
  const video = data.data?.videos?.[0];
  if (!video) return errResult("TikTok video not found in query response.");
  return {
    status: "ok",
    metrics: {
      likes: num(video.like_count),
      comments: num(video.comment_count),
      shares: num(video.share_count),
      views: num(video.view_count),
    },
    resolvedPlatformPostId:
      videoId !== input.platformPostId ? videoId : undefined,
  };
}

async function fetchPinterest(
  input: PlatformFetchInput,
): Promise<PlatformFetchResult> {
  const PINTEREST_MAX_MS = 90 * 24 * 60 * 60 * 1000;
  // Pinterest validates dates in UTC: the owner's zone (IST after midnight)
  // would send a day that is still "in the future" there. Impressions, clicks
  // and saves are therefore the last <=90 days, never lifetime; only
  // reactions/comments are lifetime (the pin analytics API has no lifetime
  // impressions; `pin_metrics` on the pin object was not verifiable).
  const tz = "UTC";
  const nowKey = calendarDayKey(new Date(), tz);
  let end = input.until ?? new Date();
  if (calendarDayKey(end, tz) > nowKey) end = new Date();
  let start = input.since ?? new Date(end.getTime() - PINTEREST_MAX_MS);
  if (end.getTime() - start.getTime() > PINTEREST_MAX_MS) {
    start = new Date(end.getTime() - PINTEREST_MAX_MS);
  }
  const fmt = (d: Date) => calendarDayKey(d, tz);
  const url = new URL(
    `https://api.pinterest.com/v5/pins/${encodeURIComponent(input.platformPostId)}/analytics`,
  );
  url.searchParams.set("start_date", fmt(start));
  url.searchParams.set("end_date", fmt(end));
  url.searchParams.set(
    "metric_types",
    "IMPRESSION,PIN_CLICK,OUTBOUND_CLICK,SAVE,TOTAL_COMMENTS,TOTAL_REACTIONS",
  );
  const { ok, data, status } = await jsonGet(url.toString(), {
    Authorization: `Bearer ${input.accessToken}`,
  });
  if (!ok) {
    const msg =
      (data as { message?: string; error?: { message?: string } })?.message ??
      (data as { error?: { message?: string } })?.error?.message ??
      `Pinterest analytics failed (${status})`;
    throwIfHttpRateLimited("pinterest", status, msg);
    if (isPlatformAuthError(msg, status)) return expiredResult("Pinterest");
    return errResult(msg);
  }
  type PinterestAnalyticsBlock = {
    summary_metrics?: Record<string, number>;
    lifetime_metrics?: Record<string, number>;
  };
  const root = data as Record<string, PinterestAnalyticsBlock | undefined>;
  const block = root.all ?? (data as PinterestAnalyticsBlock);
  const summary = block?.summary_metrics ?? {};
  const lifetime = block?.lifetime_metrics ?? {};
  return {
    status: "ok",
    metrics: {
      impressions: num(summary.IMPRESSION),
      views: num(summary.IMPRESSION),
      clicks: pick(num(summary.PIN_CLICK), num(summary.OUTBOUND_CLICK)),
      saves: num(summary.SAVE),
      likes: num(lifetime.TOTAL_REACTIONS),
      comments: num(lifetime.TOTAL_COMMENTS),
    },
  };
}

async function fetchLinkedIn(
  input: PlatformFetchInput,
): Promise<PlatformFetchResult> {
  // Best-effort: social metadata on UGC/share. Full org analytics need MDP products.
  const urn = input.platformPostId.includes("urn:")
    ? input.platformPostId
    : `urn:li:share:${input.platformPostId}`;
  const encoded = encodeURIComponent(urn);
  const url = `https://api.linkedin.com/rest/socialActions/${encoded}`;
  const { ok, data, status } = await jsonGet(url, {
    Authorization: `Bearer ${input.accessToken}`,
    "LinkedIn-Version": LINKEDIN_API_VERSION,
    "X-Restli-Protocol-Version": "2.0.0",
  });
  if (!ok) {
    const msg =
      (data as { message?: string })?.message ??
      `LinkedIn socialActions failed (${status})`;
    throwIfHttpRateLimited("linkedin", status, msg);
    // A 401 is a dead token (reconnect), not a missing MDP product.
    if (isPlatformAuthError(msg, status)) return expiredResult("LinkedIn");
    if (/permission|SCOPE/i.test(msg) || status === 403) {
      return {
        metrics: {},
        status: "unsupported",
        error:
          "LinkedIn organic analytics need Marketing Developer Platform / Community Management products. Posting still works.",
      };
    }
    return errResult(msg);
  }
  const d = data as {
    likesSummary?: { totalLikes?: number };
    commentsSummary?: { totalFirstLevelComments?: number };
    reactionSummaries?: Array<{ count?: number }>;
  };
  const reactionSum = (d.reactionSummaries ?? []).reduce(
    (acc, r) => acc + (num(r.count) ?? 0),
    0,
  );
  return {
    status: "ok",
    metrics: {
      likes: pick(num(d.likesSummary?.totalLikes), reactionSum || undefined),
      comments: num(d.commentsSummary?.totalFirstLevelComments),
    },
  };
}

export async function fetchPlatformPublicationMetrics(
  input: PlatformFetchInput,
): Promise<PlatformFetchResult> {
  switch (input.platform) {
    case "twitter_x":
      return fetchViaBatch(input);
    case "youtube":
      return fetchViaBatch(input);
    case "facebook":
      return fetchFacebook(input);
    case "instagram":
      return fetchInstagram(input);
    case "threads":
      return fetchThreads(input);
    case "tiktok":
      return fetchTikTok(input);
    case "pinterest":
      return fetchPinterest(input);
    case "linkedin":
      return fetchLinkedIn(input);
    case "bluesky":
      return fetchViaBatch(input);
    default:
      return {
        metrics: {},
        status: "unsupported",
        error: `Analytics not supported for ${input.platform}`,
      };
  }
}
