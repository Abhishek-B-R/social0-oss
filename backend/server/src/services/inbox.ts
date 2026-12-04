/**
 * Social inbox - live comments on Social0-published posts + reply.
 * No DB writes.
 */

import { and, desc, eq, gte, inArray, isNotNull, lt, lte } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  connectedAccounts,
  mediaUploads,
  postPublications,
  posts,
} from "../db/schema.js";
import {
  postScopeCondition,
  connectionScopeCondition,
} from "../lib/workspace/context.js";
import { requireWorkspaceSession } from "../lib/workspace/session.js";
import type { WorkspacePermission } from "../lib/workspace/permissions.js";
import { rpcHttpError } from "../lib/rpc-http-error.js";
import { resolveAccountAccess } from "../lib/account-access.js";
import { createAccountAccessResolver } from "../lib/account-access-memo.js";
import { listActiveConnectedAccounts } from "../lib/connected-accounts.js";
import { mapPool } from "../lib/map-pool.js";
import { PLATFORMS, type Platform } from "../lib/platforms.js";
import {
  fetchPublicationComments,
  fetchTwitterCommentsBatch,
  type CommentFetchInput,
  type CommentFetchResult,
} from "../lib/inbox/fetch-comments.js";
import { createHash } from "node:crypto";
import { replyOnPlatform } from "../lib/inbox/reply-comment.js";
import {
  inboxCommentLikeSupported,
  likeCommentOnPlatform,
} from "../lib/inbox/like-comment.js";
import {
  hideCommentOnPlatform,
  inboxCommentHideSupported,
} from "../lib/inbox/hide-comment.js";
import {
  hiddenCommentIds,
  rememberHiddenComment,
  withoutHiddenComments,
} from "../lib/inbox/hidden-comments.js";
import { fetchAccountDms, fetchDmMessages } from "../lib/inbox/fetch-dms.js";
import { replyToDmOnPlatform } from "../lib/inbox/reply-dm.js";
import { resolveInboxMedia } from "../lib/inbox/resolve-media.js";
import { verifyCommentOnPublication } from "../lib/inbox/verify-comment.js";
import { topLevelReplyTarget } from "../lib/inbox/thread-root.js";
import {
  DUPLICATE_REPLY_ERROR,
  rememberSent,
  replyDedupeKey,
  wasJustSent,
} from "../lib/inbox/reply-dedupe.js";
import { verifyDmConversationOnAccount } from "../lib/inbox/verify-dm.js";
import {
  DM_LIST_STASH,
  X_COMMENT_BATCH_STASH,
  publicationCommentsStash,
} from "../lib/inbox/read-stash.js";
import {
  expiredTokenMessage,
  isPlatformAuthError,
  TOKEN_EXPIRED_MARKER,
} from "../lib/platform-auth-errors.js";
import { isPlatformLive, livePlatformIds } from "../lib/live-platforms.js";
import { inDateWindow, parseDateWindow } from "../lib/date-window.js";
import {
  dmListFetchPlan,
  dmThreadCacheSuffix,
  olderThanDmCursor,
} from "../lib/inbox/page-param.js";
import { getUserTimezone } from "../lib/resolve-scheduled-at.js";
import { noteFetchError, noteFetchNotice, isInboxFetchNotice, staleNotice, retryNotice } from "../lib/inbox/fetch-errors.js";
import { createLiveRequestBudget, raceTimeout, LIVE_RPC_BUDGET_MS } from "../lib/live-request-budget.js";
import {
  invalidatePlatformRead,
  PlatformApiCooldownError,
  platformCommentPageRounds,
  platformFetchConcurrency,
  platformInboxSampleLimit,
  withPlatformReadCache,
  type PlatformReadResult,
} from "../lib/platform-api-cache.js";
import {
  isInboxDmPlatform,
  isWeakDmPeerName,
  mergeDmThreadIdentity,
  missingDmScopes,
  missingInboxScopes,
  reconnectScopesFromFetch,
  toInboxThreads,
  type InboxComment,
  type InboxDmListResult,
  type InboxDmThread,
  type InboxDmThreadResult,
  type InboxListResult,
  type InboxReconnectHint,
} from "../lib/inbox/types.js";

function parsePlatform(value: unknown): Platform | undefined {
  if (typeof value !== "string" || !value) return undefined;
  return PLATFORMS.find((p) => p.id === value)?.id;
}

function platformLabel(platform: string): string {
  return PLATFORMS.find((p) => p.id === platform)?.name ?? platform;
}

/**
 * A live read threw before or during the platform call. A dead token
 * (including a refresh token the provider no longer accepts) is a reconnect,
 * not a fetch error: it gets the token-expired marker so it rides the same
 * reconnect path as a missing scope. Anything else stays a fetch error, with
 * the stored-scope hint when the scopes column is short.
 */
function classifyLiveReadFailure(
  e: unknown,
  platform: string,
  fallback: string,
  missingFromDb: string[],
): { error: string; missingScopes: string[] } {
  if (isPlatformAuthError(e)) {
    return {
      error: expiredTokenMessage(platformLabel(platform)),
      missingScopes: [TOKEN_EXPIRED_MARKER],
    };
  }
  return {
    error: e instanceof Error ? e.message : fallback,
    missingScopes: missingFromDb,
  };
}

/** Keep fan-out small enough to finish inside the live RPC budget. */
const SAMPLE_LIMIT = 12;
const CONCURRENCY = 2;
/** Posts published before the window can still receive in-window comments. */
const POST_PUBLISH_SLACK_MS = 90 * 24 * 60 * 60 * 1000;
const PAGE_LIMIT_MAX = 24;
const COMMENT_PAGE_ROUNDS_MAX = 2;

function filterThreadsByActivity(
  threads: ReturnType<typeof toInboxThreads>,
  since: Date,
  until: Date,
): ReturnType<typeof toInboxThreads> {
  const inWindow = (c: InboxComment) =>
    inDateWindow(c.createdAt, since, until);
  return threads.filter(
    (t) => inWindow(t.comment) || t.replies.some(inWindow),
  );
}

function recordPlatformMessage(
  fetchErrors: InboxListResult["fetchErrors"],
  notices: InboxListResult["notices"],
  item: { accountId: string; platform: string; error: string },
  status: string,
): void {
  if (!item.error) return;
  if (status === "ok" && isInboxFetchNotice(item.error)) {
    noteFetchNotice(notices, {
      platform: item.platform,
      message: item.error,
    });
    return;
  }
  if (status === "error" || status === "ok") {
    noteFetchError(fetchErrors, item);
  }
}

function parseBefore(value: unknown): Date | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function parsePageLimit(value: unknown, fallback: number): number {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(PAGE_LIMIT_MAX, Math.max(1, Math.floor(n)));
}

type PubRow = {
  publicationId: string;
  postId: string;
  platformPostId: string | null;
  platformPostUrl: string | null;
  content: string | null;
  mediaIds: string[] | null;
  publishedAt: Date | null;
  account: {
    id: string;
    platform: string;
    platformUserId: string;
    platformUsername: string | null;
    profileImageUrl: string | null;
    scopes: string | null;
    encryptedAccessToken: string;
    encryptedRefreshToken: string | null;
  } | null;
};

/**
 * Everything the inbox core needs from a caller. The dashboard RPC passes the
 * session's active workspace; `/v1` passes the personal (main) pool.
 */
export type InboxScope = {
  resourceUserId: string;
  workspaceId: string | null;
};

async function requireUser(permission: WorkspacePermission = "view_inbox") {
  const ws = await requireWorkspaceSession(permission);
  if (!ws.ok) throw rpcHttpError(ws.error, ws.statusCode);
  return ws.ctx;
}

async function loadPubs(opts: {
  resourceUserId: string;
  workspaceId: string | null;
  since: Date;
  until: Date;
  accountId?: string;
  platform?: Platform;
  before?: Date;
  limit?: number;
}): Promise<PubRow[]> {
  const live = livePlatformIds("inboxComments");
  // An explicit platform narrows the live set; it never widens it. Without
  // this, `?platform=instagram` on /v1 forced live fetches for a network that
  // is still off in LIVE_PLATFORMS (App Review pending).
  if (!live.length) return [];
  if (opts.platform && !live.includes(opts.platform)) return [];
  const scope = {
    resourceUserId: opts.resourceUserId,
    workspaceId: opts.workspaceId,
  };
  const postFilter = postScopeCondition(scope);
  const limit = opts.limit ?? SAMPLE_LIMIT;
  const rows = await db
    .select({
      publicationId: postPublications.id,
      postId: posts.id,
      platformPostId: postPublications.platformPostId,
      platformPostUrl: postPublications.platformPostUrl,
      content: posts.finalContent,
      mediaIds: posts.mediaIds,
      publishedAt: postPublications.publishedAt,
      accountId: connectedAccounts.id,
      platform: connectedAccounts.platform,
      platformUserId: connectedAccounts.platformUserId,
      platformUsername: connectedAccounts.platformUsername,
      profileImageUrl: connectedAccounts.profileImageUrl,
      scopes: connectedAccounts.scopes,
      encryptedAccessToken: connectedAccounts.encryptedAccessToken,
      encryptedRefreshToken: connectedAccounts.encryptedRefreshToken,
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
        // The live read uses the account's tokens: the account must still be
        // in this scope, not just the post (accounts move between workspaces
        // and owners; their old publications stay behind).
        connectionScopeCondition(scope),
        eq(postPublications.status, "published"),
        isNotNull(postPublications.platformPostId),
        isNotNull(postPublications.publishedAt),
        eq(connectedAccounts.isActive, true),
        gte(
          postPublications.publishedAt,
          new Date(opts.since.getTime() - POST_PUBLISH_SLACK_MS),
        ),
        lte(postPublications.publishedAt, opts.until),
        opts.before
          ? lt(postPublications.publishedAt, opts.before)
          : undefined,
        opts.accountId
          ? eq(postPublications.connectedAccountId, opts.accountId)
          : undefined,
        opts.platform
          ? eq(connectedAccounts.platform, opts.platform)
          : inArray(connectedAccounts.platform, live),
      ),
    )
    .orderBy(desc(postPublications.publishedAt))
    .limit(limit);

  return rows.map((r) => ({
    publicationId: r.publicationId,
    postId: r.postId,
    platformPostId: r.platformPostId,
    platformPostUrl: r.platformPostUrl,
    content: r.content,
    mediaIds: r.mediaIds,
    publishedAt: r.publishedAt,
    account: r.accountId
      ? {
          id: r.accountId,
          platform: r.platform!,
          platformUserId: r.platformUserId!,
          platformUsername: r.platformUsername,
          profileImageUrl: r.profileImageUrl,
          scopes: r.scopes,
          encryptedAccessToken: r.encryptedAccessToken!,
          encryptedRefreshToken: r.encryptedRefreshToken,
        }
      : null,
  }));
}

async function resolvePostMediaUrls(
  pubs: PubRow[],
): Promise<Map<string, string>> {
  const ids = new Set<string>();
  for (const p of pubs) {
    for (const id of p.mediaIds ?? []) {
      if (id) ids.add(id);
    }
  }
  if (!ids.size) return new Map();
  const rows = await db
    .select({ id: mediaUploads.id, url: mediaUploads.url })
    .from(mediaUploads)
    .where(inArray(mediaUploads.id, [...ids]));
  const map = new Map<string, string>();
  for (const row of rows) {
    if (row.url?.trim()) map.set(row.id, row.url);
  }
  return map;
}

function firstPostMediaUrl(
  mediaIds: string[] | null | undefined,
  byId: Map<string, string>,
): string | null {
  for (const id of mediaIds ?? []) {
    const url = byId.get(id);
    if (url) return url;
  }
  return null;
}

function snippet(content: string | null): string {
  return content?.replace(/\s+/g, " ").trim().slice(0, 80) || "(No caption)";
}

/** Inbox twin of `ACCOUNT_OVER_PLAN_LIMIT_ERROR` (that one says "publish"). */
export const INBOX_ACCOUNT_OVER_PLAN_LIMIT_ERROR =
  "This account is over your plan's connected-account limit. Upgrade your plan or remove another account to manage its comments.";

type CommentMutationPub = {
  publicationId: string;
  platformPostId: string | null;
  platformPostUrl: string | null;
  postId: string;
  content: string | null;
  publishedAt: Date | null;
  accountId: string;
  platform: string;
  platformUserId: string | null;
  platformUsername: string | null;
  encryptedAccessToken: string;
  encryptedRefreshToken: string | null;
};

/**
 * Comment mutations act as the publication's connected account, so the
 * account itself must still be in the caller's scope, not just the post.
 * Moving an account to another workspace (or owner) leaves its old posts and
 * publications behind; without `connectionScopeCondition` a member of the old
 * workspace could keep replying / liking / hiding as an account that now
 * belongs to someone else's pool. Same rule as `loadDmAccounts` and the
 * publish path's `connectedAccounts.userId = post.userId` guard.
 *
 * An account switched off by the plan cap (`is_active = false`) is refused
 * too, as publish refuses it; a null `isActive` counts as active, as it does
 * in `checkSelectedAccounts`.
 */
async function loadCommentMutationPublication(
  ctx: { resourceUserId: string; workspaceId: string | null },
  publicationId: string,
): Promise<{ ok: true; row: CommentMutationPub } | { ok: false; error: string }> {
  const scope = {
    resourceUserId: ctx.resourceUserId,
    workspaceId: ctx.workspaceId,
  };
  const rows = await db
    .select({
      publicationId: postPublications.id,
      platformPostId: postPublications.platformPostId,
      platformPostUrl: postPublications.platformPostUrl,
      postId: posts.id,
      content: posts.finalContent,
      publishedAt: postPublications.publishedAt,
      accountId: connectedAccounts.id,
      platform: connectedAccounts.platform,
      platformUserId: connectedAccounts.platformUserId,
      platformUsername: connectedAccounts.platformUsername,
      encryptedAccessToken: connectedAccounts.encryptedAccessToken,
      encryptedRefreshToken: connectedAccounts.encryptedRefreshToken,
      isActive: connectedAccounts.isActive,
    })
    .from(postPublications)
    .innerJoin(posts, eq(postPublications.postId, posts.id))
    .innerJoin(
      connectedAccounts,
      eq(postPublications.connectedAccountId, connectedAccounts.id),
    )
    .where(
      and(
        postScopeCondition(scope),
        connectionScopeCondition(scope),
        eq(postPublications.id, publicationId),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row?.accountId || !row.platform) {
    return { ok: false, error: "Publication not found." };
  }
  if (row.isActive === false) {
    return { ok: false, error: INBOX_ACCOUNT_OVER_PLAN_LIMIT_ERROR };
  }
  // Same rollout gate as the list: a network still waiting on App Review must
  // not be reachable by naming one of its publications (reply, like, hide).
  if (!isPlatformLive("inboxComments", row.platform)) {
    return {
      ok: false,
      error: `Comments are not available yet for ${platformLabel(row.platform)}.`,
    };
  }
  return { ok: true, row: row as CommentMutationPub };
}

function commentFetchInputForMutation(
  row: CommentMutationPub,
  accessToken: string,
  accessSecret: string | null | undefined,
): CommentFetchInput {
  return {
    platform: row.platform,
    platformPostId: row.platformPostId!,
    platformPostUrl: row.platformPostUrl,
    platformUserId: row.platformUserId ?? "",
    accessToken,
    accessSecret,
    accountId: row.accountId,
    accountLabel: row.platformUsername,
    postId: row.postId,
    publicationId: row.publicationId,
    postSnippet: snippet(row.content),
    postContent: row.content?.trim() || snippet(row.content),
    postPublishedAt: row.publishedAt?.toISOString() ?? null,
  };
}

async function assertCommentOnPublication(
  row: CommentMutationPub,
  commentId: string,
  accessToken: string,
  accessSecret: string | null | undefined,
): ReturnType<typeof verifyCommentOnPublication> {
  if (!row.platformPostId?.trim()) {
    return { ok: false, error: "Publication has no platform post id." };
  }
  return verifyCommentOnPublication(
    commentFetchInputForMutation(row, accessToken, accessSecret),
    commentId,
  );
}

export type InboxCommentsInput = {
  accountId?: unknown;
  platform?: unknown;
  range?: unknown;
  since?: unknown;
  until?: unknown;
  before?: unknown;
  limit?: unknown;
  fresh?: unknown;
};

/** Dashboard RPC entry point - resolves the session's active workspace. */
export async function listInboxComments(
  input: InboxCommentsInput,
): Promise<InboxListResult> {
  return listInboxCommentsForScope(await requireUser(), input);
}

/**
 * Core comment list. Callers own authorization and pass the resolved scope, so
 * `/v1` (API keys - personal pool) and the dashboard RPC share one code path.
 */
export async function listInboxCommentsForScope(
  ctx: InboxScope,
  input: InboxCommentsInput,
): Promise<InboxListResult> {
  const timeZone = await getUserTimezone(ctx.resourceUserId);
  const { range, since, until } = parseDateWindow(input, timeZone);
  const accountId =
    typeof input.accountId === "string" && input.accountId
      ? input.accountId
      : undefined;
  const platform = parsePlatform(input.platform);
  if (platform && !isPlatformLive("inboxComments", platform)) {
    // Same shape the dashboard gets for a network without a comments API:
    // an empty page plus `unsupported`, and no platform call was made.
    return {
      range,
      since: since.toISOString(),
      until: until.toISOString(),
      timeZone,
      threads: [],
      accountsNeedingReconnect: [],
      unsupported: [platform],
      fetchErrors: [],
      notices: [],
      fetchedAt: new Date().toISOString(),
      sampled: false,
      sampleLimit: 0,
      hasMore: false,
      nextBefore: null,
    };
  }
  const before = parseBefore(input.before);
  const fresh = input.fresh === true;
  const limit = parsePageLimit(
    input.limit,
    platformInboxSampleLimit(platform, SAMPLE_LIMIT, {
      allAccounts: !accountId,
    }),
  );
  const pageRounds = platformCommentPageRounds(platform, COMMENT_PAGE_ROUNDS_MAX);
  const fetchConcurrency = platform
    ? platformFetchConcurrency(platform, CONCURRENCY)
    : 1;

  const reconnect = new Map<string, InboxReconnectHint>();
  /** Accounts that returned comments/OK this request - do not nag from stale DB scopes. */
  const fetchOkAccounts = new Set<string>();
  const unsupported = new Set<string>();
  const fetchErrors: InboxListResult["fetchErrors"] = [];
  const notices: InboxListResult["notices"] = [];
  const allComments: InboxComment[] = [];
  /** Comments hidden through Social0, per account (cached copies predate the hide). */
  const hiddenByAccount = new Map<string, Promise<Set<string>>>();
  const hiddenFor = (account: { id: string; platform: string }) => {
    if (!inboxCommentHideSupported(account.platform)) return null;
    let ids = hiddenByAccount.get(account.id);
    if (!ids) {
      ids = hiddenCommentIds(account.id);
      hiddenByAccount.set(account.id, ids);
    }
    return ids;
  };
  const budget = createLiveRequestBudget();
  let budgetHit = false;
  /** Tokens resolved once per account, and only on a cache miss. */
  const resolveAccess = createAccountAccessResolver();

  let cursorBefore = before;
  let hasMore = false;
  let nextBefore: string | null = null;
  let builtThreads: InboxListResult["threads"] | null = null;

  for (let round = 0; round < pageRounds; round++) {
    if (budget.isExpired()) {
      budgetHit = true;
      break;
    }
    const pubs = await loadPubs({
      resourceUserId: ctx.resourceUserId,
      workspaceId: ctx.workspaceId,
      since,
      until,
      accountId,
      platform,
      before: cursorBefore,
      limit,
    });
    if (!pubs.length) {
      hasMore = false;
      nextBefore = null;
      break;
    }

    const mediaById = await resolvePostMediaUrls(pubs);

    const fetchInputFor = (
      row: PubRow,
      accessToken: string,
      accessSecret: string | null | undefined,
    ): CommentFetchInput => ({
      platform: row.account!.platform,
      platformPostId: row.platformPostId!,
      platformPostUrl: row.platformPostUrl,
      platformUserId: row.account!.platformUserId,
      accessToken,
      accessSecret,
      accountId: row.account!.id,
      accountLabel: row.account!.platformUsername,
      postId: row.postId,
      publicationId: row.publicationId,
      postSnippet: snippet(row.content),
      postContent: row.content?.trim() || snippet(row.content),
      postMediaUrl: firstPostMediaUrl(row.mediaIds, mediaById),
      postPublishedAt: row.publishedAt?.toISOString() ?? null,
      postAccountImageUrl: row.account!.profileImageUrl,
      since: since.toISOString(),
    });

    // X Recent Search is the scarcest API we call: batch every X post on
    // this page into ONE cached search per account instead of one per post.
    const xBatches = new Map<
      string,
      Promise<PlatformReadResult<Record<string, CommentFetchResult>>>
    >();
    const xWindowStart = new Date(
      Math.floor((Date.now() - 7 * 24 * 60 * 60 * 1000) / 86_400_000) * 86_400_000,
    );
    const xAccountBatch = (account: NonNullable<PubRow["account"]>) => {
      let batch = xBatches.get(account.id);
      if (!batch) {
        batch = (async () => {
          const rows = pubs.filter(
            (r) => r.account?.id === account.id && r.platformPostId,
          );
          const idsKey = createHash("sha1")
            .update(rows.map((r) => r.platformPostId).sort().join(","))
            .digest("hex")
            .slice(0, 16);
          return withPlatformReadCache({
            platform: account.platform,
            accountId: account.id,
            kind: "inbox_comments",
            suffix: `batch:${idsKey}:${xWindowStart.toISOString()}`,
            fresh,
            stash: X_COMMENT_BATCH_STASH,
            fetch: async () => {
              const { accessToken, accessSecret } = await resolveAccess(account);
              // X Recent Search only looks back 7 days, so fetch that whole
              // window once (day-aligned) and filter by the picked range after
              // the cache. Switching 7D/2W/4W then never spends X quota again.
              return fetchTwitterCommentsBatch(
                rows.map((r) => ({
                  ...fetchInputFor(r, accessToken, accessSecret),
                  since: xWindowStart.toISOString(),
                })),
              );
            },
          });
        })();
        xBatches.set(account.id, batch);
      }
      return batch;
    };

    /** Index of the first publication the budget cut skipped (mapPool skips a tail). */
    let firstSkipped = pubs.length;
    await mapPool(
      pubs,
      fetchConcurrency,
      async (row) => {
      if (!row.platformPostId || !row.account) return;
      const missing = missingInboxScopes(row.account.platform, row.account.scopes);
      try {
        let result: CommentFetchResult;
        try {
          let rateLimited = false;
          let cachedAt: number | undefined;
          if (row.account.platform === "twitter_x") {
            const cached = await xAccountBatch(row.account);
            result =
              cached.data[row.publicationId] ??
              ({ comments: [], status: "ok" } satisfies CommentFetchResult);
            rateLimited = Boolean(cached.rateLimited);
            cachedAt = cached.cachedAt;
          } else {
            const account = row.account;
            const cached = await withPlatformReadCache({
              platform: account.platform,
              accountId: account.id,
              kind: "inbox_comments",
              suffix: `${row.publicationId}:${since.toISOString()}`,
              fresh,
              stash: publicationCommentsStash(row.publicationId),
              fetch: async () => {
                const { accessToken, accessSecret } = await resolveAccess(account);
                return fetchPublicationComments(
                  fetchInputFor(row, accessToken, accessSecret),
                );
              },
            });
            result = cached.data;
            rateLimited = Boolean(cached.rateLimited);
            cachedAt = cached.cachedAt;
          }
          if (rateLimited) {
            noteFetchNotice(notices, staleNotice(row.account.platform, "comments", cachedAt));
          }
        } catch (e) {
          if (e instanceof PlatformApiCooldownError) {
            noteFetchNotice(notices, retryNotice(row.account.platform, "comments", e.retryAt));
            return;
          }
          throw e;
        }
        const hidden = hiddenFor(row.account);
        allComments.push(
          ...(hidden
            ? withoutHiddenComments(result.comments, await hidden)
            : result.comments),
        );
        if (result.status === "ok" || result.comments.length > 0) {
          fetchOkAccounts.add(row.account.id);
        }
        const scopes = reconnectScopesFromFetch(result);
        if (scopes.length) {
          reconnect.set(row.account.id, {
            accountId: row.account.id,
            platform: row.account.platform,
            username: row.account.platformUsername,
            missingScopes: scopes,
          });
        }
        if (result.status === "unsupported") {
          unsupported.add(row.account.platform);
        }
        if (result.error) {
          recordPlatformMessage(
            fetchErrors,
            notices,
            {
              accountId: row.account.id,
              platform: row.account.platform,
              error: result.error,
            },
            result.status,
          );
        }
      } catch (e) {
        const failure = classifyLiveReadFailure(
          e,
          row.account.platform,
          "Comment fetch failed",
          missing,
        );
        noteFetchError(fetchErrors, {
          accountId: row.account.id,
          platform: row.account.platform,
          error: failure.error,
        });
        if (failure.missingScopes.length) {
          reconnect.set(row.account.id, {
            accountId: row.account.id,
            platform: row.account.platform,
            username: row.account.platformUsername,
            missingScopes: failure.missingScopes,
          });
        }
      }
    },
      {
        shouldContinue: () => {
          if (budget.isExpired()) {
            budgetHit = true;
            return false;
          }
          return true;
        },
        onSkip: (_row, index) => {
          firstSkipped = Math.min(firstSkipped, index);
        },
      },
    );

    const threads = filterThreadsByActivity(
      toInboxThreads(allComments),
      since,
      until,
    );
    builtThreads = threads;
    if (firstSkipped < pubs.length) {
      // The budget ran out before the tail of this page was fetched. The
      // cursor must stop at the oldest publication actually read, so the next
      // page starts with the first skipped one instead of jumping past it.
      hasMore = true;
      const lastFetched = firstSkipped > 0 ? pubs[firstSkipped - 1] : undefined;
      nextBefore = lastFetched
        ? lastFetched.publishedAt?.toISOString() ?? null
        : cursorBefore?.toISOString() ?? null;
      break;
    }
    hasMore = pubs.length >= limit;
    const lastPub = pubs[pubs.length - 1];
    nextBefore = hasMore ? lastPub?.publishedAt?.toISOString() ?? null : null;

    if (threads.length > 0 || !hasMore || budgetHit) break;
    cursorBefore = lastPub?.publishedAt ?? undefined;
    if (!cursorBefore) break;
  }

  if (budgetHit) {
    noteFetchNotice(notices, {
      platform: "all",
      message:
        "Partial results - request budget reached. Scroll or refresh for more.",
    });
  }

  const accountRows = await listActiveConnectedAccounts(ctx);
  for (const a of accountRows) {
    if (!isPlatformLive("inboxComments", a.platform)) continue;
    // Skip accounts that already worked this request (stale scopes column).
    if (fetchOkAccounts.has(a.id)) continue;
    const missing = missingInboxScopes(a.platform, a.scopes);
    if (missing.length && !reconnect.has(a.id)) {
      reconnect.set(a.id, {
        accountId: a.id,
        platform: a.platform,
        username: a.username,
        missingScopes: missing,
      });
    }
  }

  // Rounds already built this list; only rebuild when no round ran.
  const filteredThreads =
    builtThreads ??
    filterThreadsByActivity(toInboxThreads(allComments), since, until);

  return {
    range,
    since: since.toISOString(),
    until: until.toISOString(),
    timeZone,
    threads: filteredThreads,
    accountsNeedingReconnect: [...reconnect.values()],
    unsupported: [...unsupported],
    fetchErrors,
    notices,
    fetchedAt: new Date().toISOString(),
    sampled: hasMore,
    sampleLimit: limit,
    hasMore,
    nextBefore,
  };
}

export type InboxReplyCommentInput = {
  publicationId?: unknown;
  commentId?: unknown;
  text?: unknown;
  mediaId?: unknown;
};

export type InboxMutationResult =
  | { ok: true; replyId?: string }
  | { ok: false; error: string };

export async function replyToInboxComment(
  input: InboxReplyCommentInput,
): Promise<InboxMutationResult> {
  return replyToInboxCommentForScope(
    await requireUser("reply_comments"),
    input,
  );
}

export async function replyToInboxCommentForScope(
  ctx: InboxScope,
  input: InboxReplyCommentInput,
): Promise<InboxMutationResult> {
  if (typeof input.publicationId !== "string" || !input.publicationId) {
    return { ok: false, error: "publicationId required" };
  }
  if (typeof input.commentId !== "string" || !input.commentId) {
    return { ok: false, error: "commentId required" };
  }
  const text = typeof input.text === "string" ? input.text : "";
  const mediaId = typeof input.mediaId === "string" ? input.mediaId : undefined;
  if (!text.trim() && !mediaId) {
    return { ok: false, error: "text or mediaId required" };
  }

  const loaded = await loadCommentMutationPublication(ctx, input.publicationId);
  if (!loaded.ok) return loaded;
  const row = loaded.row;
  if (row.platform === "linkedin") {
    return { ok: false, error: `Replies are not supported for ${row.platform} yet.` };
  }

  const account = {
    id: row.accountId,
    platform: row.platform,
    platformUserId: row.platformUserId ?? "",
    platformUsername: row.platformUsername,
    scopes: null,
    encryptedAccessToken: row.encryptedAccessToken,
    encryptedRefreshToken: row.encryptedRefreshToken,
  };

  const dedupeKey = replyDedupeKey([
    "comment",
    row.accountId,
    input.commentId,
    text.trim(),
    mediaId,
  ]);
  if (wasJustSent(dedupeKey)) return { ok: false, error: DUPLICATE_REPLY_ERROR };

  try {
    const { accessToken, accessSecret } = await resolveAccountAccess(account);
    const bound = await assertCommentOnPublication(
      row,
      input.commentId,
      accessToken,
      accessSecret,
    );
    if (!bound.ok) return bound;
    let mediaUrl: string | null = null;
    let mediaMimeType: string | null = null;
    if (mediaId) {
      const resolved = await resolveInboxMedia(ctx.resourceUserId, mediaId);
      if ("error" in resolved) return { ok: false, error: resolved.error };
      mediaUrl = resolved.url;
      mediaMimeType = resolved.mimeType;
    }
    const target = topLevelReplyTarget(
      row.platform,
      bound.comments,
      input.commentId,
      text,
    );
    const sent = await replyOnPlatform({
      platform: row.platform,
      commentId: target.commentId,
      text: target.text,
      mediaUrl,
      mediaMimeType,
      accessToken,
      accessSecret,
      accountId: row.accountId,
      platformUserId: row.platformUserId ?? "me",
      platformPostId: row.platformPostId ?? undefined,
      accountHandle: row.platformUsername,
    });
    if (sent.ok) rememberSent(dedupeKey);
    return sent;
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Reply failed",
    };
  }
}

export type InboxLikeCommentInput = {
  publicationId?: unknown;
  commentId?: unknown;
  unlike?: unknown;
};

export type InboxOkResult = { ok: true } | { ok: false; error: string };

export async function likeInboxComment(
  input: InboxLikeCommentInput,
): Promise<InboxOkResult> {
  return likeInboxCommentForScope(await requireUser("reply_comments"), input);
}

export async function likeInboxCommentForScope(
  ctx: InboxScope,
  input: InboxLikeCommentInput,
): Promise<InboxOkResult> {
  if (typeof input.publicationId !== "string" || !input.publicationId) {
    return { ok: false, error: "publicationId required" };
  }
  if (typeof input.commentId !== "string" || !input.commentId) {
    return { ok: false, error: "commentId required" };
  }
  const unlike = input.unlike === true;

  const loaded = await loadCommentMutationPublication(ctx, input.publicationId);
  if (!loaded.ok) return loaded;
  const row = loaded.row;
  if (!inboxCommentLikeSupported(row.platform)) {
    return {
      ok: false,
      error: `${unlike ? "Unliking" : "Liking"} comments is not supported for ${row.platform} yet.`,
    };
  }

  const account = {
    id: row.accountId,
    platform: row.platform,
    platformUserId: row.platformUserId ?? "",
    platformUsername: row.platformUsername,
    scopes: null,
    encryptedAccessToken: row.encryptedAccessToken,
    encryptedRefreshToken: row.encryptedRefreshToken,
  };

  try {
    const { accessToken, accessSecret } = await resolveAccountAccess(account);
    const bound = await assertCommentOnPublication(
      row,
      input.commentId,
      accessToken,
      accessSecret,
    );
    if (!bound.ok) return bound;
    return await likeCommentOnPlatform({
      platform: row.platform,
      commentId: input.commentId,
      accessToken,
      accessSecret,
      platformUserId: row.platformUserId ?? "me",
      accountId: row.accountId,
      accountHandle: row.platformUsername,
      unlike,
    });
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : unlike ? "Unlike failed" : "Like failed",
    };
  }
}

export type InboxHideCommentInput = {
  publicationId?: unknown;
  commentId?: unknown;
};

export async function hideInboxComment(
  input: InboxHideCommentInput,
): Promise<InboxOkResult> {
  return hideInboxCommentForScope(await requireUser("reply_comments"), input);
}

export async function hideInboxCommentForScope(
  ctx: InboxScope,
  input: InboxHideCommentInput,
): Promise<InboxOkResult> {
  if (typeof input.publicationId !== "string" || !input.publicationId) {
    return { ok: false, error: "publicationId required" };
  }
  if (typeof input.commentId !== "string" || !input.commentId) {
    return { ok: false, error: "commentId required" };
  }

  const loaded = await loadCommentMutationPublication(ctx, input.publicationId);
  if (!loaded.ok) return loaded;
  const row = loaded.row;
  if (!inboxCommentHideSupported(row.platform)) {
    return {
      ok: false,
      error: `Hiding comments is not supported for ${row.platform} yet.`,
    };
  }

  const account = {
    id: row.accountId,
    platform: row.platform,
    platformUserId: row.platformUserId ?? "",
    platformUsername: row.platformUsername,
    scopes: null,
    encryptedAccessToken: row.encryptedAccessToken,
    encryptedRefreshToken: row.encryptedRefreshToken,
  };

  try {
    const { accessToken, accessSecret } = await resolveAccountAccess(account);
    const bound = await assertCommentOnPublication(
      row,
      input.commentId,
      accessToken,
      accessSecret,
    );
    if (!bound.ok) return bound;
    const hidden = await hideCommentOnPlatform({
      platform: row.platform,
      commentId: input.commentId,
      accessToken,
    });
    if (hidden.ok) {
      // Cached comment lists still hold it until they expire.
      await rememberHiddenComment(row.accountId, input.commentId);
    }
    return hidden;
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Hide failed",
    };
  }
}

type DmAccountRow = {
  id: string;
  platform: string;
  platformUserId: string;
  platformUsername: string | null;
  profileImageUrl: string | null;
  scopes: string | null;
  platformMetadata: Record<string, unknown> | null;
  encryptedAccessToken: string;
  encryptedRefreshToken: string | null;
};

async function loadDmAccounts(
  ctx: { resourceUserId: string; workspaceId: string | null },
  accountId?: string,
): Promise<DmAccountRow[]> {
  const live = livePlatformIds("inboxDms");
  if (!live.length) return [];
  return db
    .select({
      id: connectedAccounts.id,
      platform: connectedAccounts.platform,
      platformUserId: connectedAccounts.platformUserId,
      platformUsername: connectedAccounts.platformUsername,
      profileImageUrl: connectedAccounts.profileImageUrl,
      scopes: connectedAccounts.scopes,
      platformMetadata: connectedAccounts.platformMetadata,
      encryptedAccessToken: connectedAccounts.encryptedAccessToken,
      encryptedRefreshToken: connectedAccounts.encryptedRefreshToken,
    })
    .from(connectedAccounts)
    .where(
      and(
        connectionScopeCondition(ctx),
        eq(connectedAccounts.isActive, true),
        inArray(connectedAccounts.platform, live),
        accountId ? eq(connectedAccounts.id, accountId) : undefined,
      ),
    );
}

const DM_CONCURRENCY = 1;
/** TikTok Business Messaging keeps 90 days of conversations. */
const TIKTOK_DM_HISTORY_MS = 90 * 24 * 60 * 60 * 1000;
const DM_SAMPLE_LIMIT = 8;

export type InboxDmsInput = {
  accountId?: unknown;
  range?: unknown;
  since?: unknown;
  until?: unknown;
  before?: unknown;
  limit?: unknown;
  fresh?: unknown;
};

export async function listInboxDms(
  input: InboxDmsInput,
): Promise<InboxDmListResult> {
  return listInboxDmsForScope(await requireUser(), input);
}

/** Core DM list. See `listInboxCommentsForScope` for the scope contract. */
export async function listInboxDmsForScope(
  ctx: InboxScope,
  input: InboxDmsInput,
): Promise<InboxDmListResult> {
  const timeZone = await getUserTimezone(ctx.resourceUserId);
  const { range, since, until } = parseDateWindow(input, timeZone);
  const fresh = input.fresh === true;
  const accountId =
    typeof input.accountId === "string" && input.accountId
      ? input.accountId
      : undefined;
  const beforeMs = parseBefore(input.before)?.getTime();
  const limit = parsePageLimit(input.limit, DM_SAMPLE_LIMIT);
  // One cached platform read per account serves every range and every
  // "Load older" page; both are filters applied below.
  const fetchPlan = dmListFetchPlan({ since });

  const accounts = await loadDmAccounts(ctx, accountId);
  const dmAccounts = accountId ? accounts : accounts.slice(0, DM_SAMPLE_LIMIT);
  const reconnect = new Map<string, InboxReconnectHint>();
  const unsupported = new Set<string>();
  const fetchErrors: InboxDmListResult["fetchErrors"] = [];
  const notices: InboxDmListResult["notices"] = [];
  const threads: InboxDmThread[] = [];
  const budget = createLiveRequestBudget();
  let budgetHit = false;
  let skippedAccounts = 0;

  await mapPool(
    dmAccounts,
    DM_CONCURRENCY,
    async (row) => {
    if (!isInboxDmPlatform(row.platform)) {
      unsupported.add(row.platform);
      return;
    }
    const missing = missingDmScopes(row.platform, row.scopes);
    try {
      let result;
      try {
        const cached = await withPlatformReadCache({
          platform: row.platform,
          accountId: row.id,
          kind: "inbox_dms",
          suffix: fetchPlan.suffix,
          fresh,
          stash: DM_LIST_STASH,
          // Tokens only on a cache miss (see createAccountAccessResolver).
          fetch: async () => {
            const { accessToken, accessSecret } = await resolveAccountAccess(row);
            return fetchAccountDms(
              {
                id: row.id,
                platform: row.platform,
                platformUserId: row.platformUserId,
                platformUsername: row.platformUsername,
                ownerUserId: ctx.resourceUserId,
                profileImageUrl: row.profileImageUrl,
                accessToken,
                accessSecret,
              },
              fetchPlan.fetchSince,
              new Date(),
            );
          },
        });
        result = cached.data;
        if (cached.rateLimited) {
          noteFetchNotice(notices, staleNotice(row.platform, "DMs", cached.cachedAt));
        }
      } catch (e) {
        if (e instanceof PlatformApiCooldownError) {
          noteFetchNotice(notices, retryNotice(row.platform, "DMs", e.retryAt));
          return;
        }
        throw e;
      }
      // The read covers the whole lookback (and the stash may be older):
      // keep only this window.
      threads.push(
        ...result.threads.filter((t) =>
          inDateWindow(t.lastMessageAt, since, until, { keepUndated: false }),
        ),
      );
      if (
        row.platform === "tiktok" &&
        until.getTime() - since.getTime() > TIKTOK_DM_HISTORY_MS
      ) {
        noteFetchNotice(notices, {
          platform: row.platform,
          message: "TikTok DMs only go back 90 days.",
        });
      }
      const scopes = reconnectScopesFromFetch(result);
      if (scopes.length) {
        reconnect.set(row.id, {
          accountId: row.id,
          platform: row.platform,
          username: row.platformUsername,
          missingScopes: scopes,
        });
      }
      if (result.status === "unsupported") unsupported.add(row.platform);
      if (result.error) {
        recordPlatformMessage(
          fetchErrors,
          notices,
          {
            accountId: row.id,
            platform: row.platform,
            error: result.error,
          },
          result.status,
        );
      }
    } catch (e) {
      const failure = classifyLiveReadFailure(
        e,
        row.platform,
        "DM fetch failed",
        missing,
      );
      noteFetchError(fetchErrors, {
        accountId: row.id,
        platform: row.platform,
        error: failure.error,
      });
      if (failure.missingScopes.length) {
        reconnect.set(row.id, {
          accountId: row.id,
          platform: row.platform,
          username: row.platformUsername,
          missingScopes: failure.missingScopes,
        });
      }
    }
  },
    {
      shouldContinue: () => {
        if (budget.isExpired()) {
          budgetHit = true;
          return false;
        }
        return true;
      },
      onSkip: () => {
        skippedAccounts++;
      },
    },
  );

  if (budgetHit) {
    noteFetchNotice(notices, {
      platform: "all",
      message:
        "Partial results - request budget reached. Refresh for more conversations.",
    });
  }

  threads.sort((a, b) =>
    (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? ""),
  );
  const older = olderThanDmCursor(threads, beforeMs);
  const page = older.slice(0, limit);
  let hasMore = older.length > limit;
  let nextBefore = page[page.length - 1]?.lastMessageAt ?? null;
  if (skippedAccounts > 0) {
    // Accounts the budget skipped may hold conversations anywhere in this
    // window, including newer than this page's oldest row. Advancing the
    // cursor would cut them off for good (later pages fetch only older than
    // `before`), so hold this cursor: the next request reads the fetched
    // accounts from cache and spends its budget on the rest. The first page
    // has no cursor to hold, so it offers none and the notice asks for a
    // refresh. Callers de-duplicate repeated rows by conversation.
    hasMore = true;
    nextBefore = beforeMs != null ? new Date(beforeMs).toISOString() : null;
  }
  return {
    range,
    since: since.toISOString(),
    until: until.toISOString(),
    timeZone,
    threads: page,
    accountsNeedingReconnect: [...reconnect.values()],
    unsupported: [...unsupported],
    fetchErrors,
    notices,
    fetchedAt: new Date().toISOString(),
    sampled: hasMore,
    sampleLimit: limit,
    hasMore,
    nextBefore,
  };
}

async function loadDmAccount(
  ctx: { resourceUserId: string; workspaceId: string | null },
  accountId: string,
): Promise<DmAccountRow | null> {
  const rows = await loadDmAccounts(ctx, accountId);
  return rows[0] ?? null;
}

export type InboxDmThreadInput = {
  accountId?: unknown;
  conversationId?: unknown;
  peerId?: unknown;
  /** `nextCursor` from a previous page; omit for the newest page. */
  cursor?: unknown;
  fresh?: unknown;
};

/** Platform cursors are opaque but short; anything longer is not one of ours. */
const DM_CURSOR_MAX_LENGTH = 2048;

/**
 * Why a DM thread read failed. `/v1` maps `not_found` to 404, `rate_limited`
 * to 429 + Retry-After, and everything else to 400 - a platform hiccup must
 * not be reported as a missing thread.
 */
export type InboxDmThreadErrorCode =
  | "invalid"
  | "not_found"
  | "unsupported"
  | "fetch_failed"
  /** Platform (or Social0's pacing) is throttling this account; retry later. */
  | "rate_limited";

export type InboxDmThreadError = {
  error: string;
  code: InboxDmThreadErrorCode;
  /** Present with `rate_limited`: seconds until a retry can succeed. */
  retryAfterSec?: number;
};

export async function getInboxDmThread(
  input: InboxDmThreadInput,
): Promise<InboxDmThreadResult | InboxDmThreadError> {
  return getInboxDmThreadForScope(await requireUser(), input);
}

export async function getInboxDmThreadForScope(
  ctx: InboxScope,
  input: InboxDmThreadInput,
): Promise<InboxDmThreadResult | InboxDmThreadError> {
  if (typeof input.accountId !== "string" || !input.accountId) {
    return { error: "accountId required", code: "invalid" };
  }
  if (typeof input.conversationId !== "string" || !input.conversationId) {
    return { error: "conversationId required", code: "invalid" };
  }
  const peerId = typeof input.peerId === "string" ? input.peerId : "";
  const fresh = input.fresh === true;
  let cursor: string | null = null;
  if (input.cursor != null && input.cursor !== "") {
    if (
      typeof input.cursor !== "string" ||
      input.cursor.length > DM_CURSOR_MAX_LENGTH
    ) {
      return { error: "Invalid cursor", code: "invalid" };
    }
    cursor = input.cursor;
  }

  const row = await loadDmAccount(ctx, input.accountId);
  if (!row) return { error: "Account not found", code: "not_found" };
  if (!isInboxDmPlatform(row.platform)) {
    return {
      error: `DMs are not supported for ${row.platform}.`,
      code: "unsupported",
    };
  }

  try {
    const cached = await raceTimeout(
      withPlatformReadCache({
        platform: row.platform,
        accountId: row.id,
        kind: "inbox_dm_thread",
        suffix: dmThreadCacheSuffix(input.conversationId, cursor),
        fresh,
        // Tokens only on a cache miss (see createAccountAccessResolver).
        fetch: async () => {
          const { accessToken, accessSecret } = await resolveAccountAccess(row);
          return fetchDmMessages(
            {
              id: row.id,
              platform: row.platform,
              platformUserId: row.platformUserId,
              platformUsername: row.platformUsername,
              ownerUserId: ctx.resourceUserId,
              profileImageUrl: row.profileImageUrl,
              accessToken,
              accessSecret,
            },
            input.conversationId as string,
            peerId,
            cursor,
          );
        },
      }),
      LIVE_RPC_BUDGET_MS,
      "inbox DM thread",
    );
    const result = cached.data;
    if (result.status !== "ok") {
      return {
        error: result.error ?? "Failed to load conversation",
        code: "fetch_failed",
      };
    }
    const fallback: InboxDmThread = {
      conversationId: input.conversationId,
      platform: row.platform,
      accountId: row.id,
      accountLabel: row.platformUsername,
      accountProfileImageUrl: row.profileImageUrl,
      peerId,
      peerName: "Conversation",
      peerHandle: null,
      lastMessageAt: result.messages.at(-1)?.createdAt ?? null,
      snippet: result.messages.at(-1)?.text ?? "",
      canReply: true,
    };
    const thread = result.thread
      ? mergeDmThreadIdentity(result.thread, fallback)
      : fallback;
    // Prefer a non-placeholder author on the latest inbound message when thread
    // identity is still weak (common when X/Bluesky omit participant expands).
    if (isWeakDmPeerName(thread.peerName)) {
      const inbound = [...result.messages].reverse().find((m) => !m.isOwn);
      if (inbound && !isWeakDmPeerName(inbound.authorName)) {
        thread.peerName = inbound.authorName;
        thread.peerHandle = inbound.authorHandle ?? thread.peerHandle;
        thread.peerAvatarUrl =
          inbound.authorAvatarUrl ?? thread.peerAvatarUrl ?? null;
      }
    }
    const nextCursor = result.nextCursor ?? null;
    return {
      conversationId: input.conversationId,
      thread,
      messages: result.messages,
      nextCursor,
      hasMore: nextCursor != null,
      fetchedAt: new Date().toISOString(),
    };
  } catch (e) {
    if (e instanceof PlatformApiCooldownError) {
      return {
        error: e.message,
        code: "rate_limited",
        retryAfterSec: e.retryAfterSec(),
      };
    }
    return {
      error: classifyLiveReadFailure(
        e,
        row.platform,
        "Failed to load conversation",
        [],
      ).error,
      code: "fetch_failed",
    };
  }
}

export type InboxReplyDmInput = {
  accountId?: unknown;
  conversationId?: unknown;
  peerId?: unknown;
  text?: unknown;
  mediaId?: unknown;
};

export type InboxDmReplyResult =
  | { ok: true; messageId?: string; warning?: string }
  | { ok: false; error: string };

export async function replyToInboxDm(
  input: InboxReplyDmInput,
): Promise<InboxDmReplyResult> {
  return replyToInboxDmForScope(await requireUser("reply_dms"), input);
}

export async function replyToInboxDmForScope(
  ctx: InboxScope,
  input: InboxReplyDmInput,
): Promise<InboxDmReplyResult> {
  if (typeof input.accountId !== "string" || !input.accountId) {
    return { ok: false, error: "accountId required" };
  }
  if (typeof input.conversationId !== "string" || !input.conversationId) {
    return { ok: false, error: "conversationId required" };
  }
  const text = typeof input.text === "string" ? input.text : "";
  const mediaId = typeof input.mediaId === "string" ? input.mediaId : undefined;
  if (!text.trim() && !mediaId) {
    return { ok: false, error: "text or mediaId required" };
  }
  const peerId = typeof input.peerId === "string" ? input.peerId : "";

  const row = await loadDmAccount(ctx, input.accountId);
  if (!row) return { ok: false, error: "Account not found." };
  if (!isInboxDmPlatform(row.platform)) {
    return { ok: false, error: `DMs are not supported for ${row.platform}.` };
  }

  const dedupeKey = replyDedupeKey([
    "dm",
    row.id,
    input.conversationId,
    text.trim(),
    mediaId,
  ]);
  if (wasJustSent(dedupeKey)) return { ok: false, error: DUPLICATE_REPLY_ERROR };

  try {
    const { accessToken, accessSecret } = await resolveAccountAccess(row);
    const bound = await verifyDmConversationOnAccount(
      {
        id: row.id,
        platform: row.platform,
        platformUserId: row.platformUserId,
        platformUsername: row.platformUsername,
        ownerUserId: ctx.resourceUserId,
        profileImageUrl: row.profileImageUrl,
        accessToken,
        accessSecret,
      },
      input.conversationId,
    );
    if (!bound.ok) return bound;
    // The recipient is whoever the verified conversation is with. A caller
    // supplied peer id only fills the gap when the platform did not expose
    // one; it must never redirect a send away from the verified peer, or a
    // valid conversation id becomes a way to message any user id as the
    // connected account.
    const sendPeerId = resolveDmRecipient(bound.peerId, peerId);
    if (!sendPeerId.ok) return sendPeerId;
    let mediaUrl: string | null = null;
    let mediaMimeType: string | null = null;
    if (mediaId) {
      const resolved = await resolveInboxMedia(ctx.resourceUserId, mediaId);
      if ("error" in resolved) return { ok: false, error: resolved.error };
      mediaUrl = resolved.url;
      mediaMimeType = resolved.mimeType;
    }
    const sent = await replyToDmOnPlatform({
      platform: row.platform,
      conversationId: input.conversationId,
      peerId: sendPeerId.peerId,
      text,
      mediaUrl,
      mediaMimeType,
      accessToken,
      accessSecret,
      platformUserId: row.platformUserId,
      accountId: row.id,
      accountHandle: row.platformUsername,
    });
    if (sent.ok) {
      // The cached newest page predates this message; drop it so the next
      // read (any client, any tab) shows what was actually sent.
      // The list's snippet / last-activity time is stale too. Only the shared
      // fixed-lookback entry is dropped; wider `since:` windows age out on TTL.
      await Promise.all([
        invalidatePlatformRead({
          platform: row.platform,
          accountId: row.id,
          kind: "inbox_dm_thread",
          suffix: dmThreadCacheSuffix(input.conversationId, null),
        }),
        invalidatePlatformRead({
          platform: row.platform,
          accountId: row.id,
          kind: "inbox_dms",
          suffix: dmListFetchPlan({ since: new Date() }).suffix,
        }),
      ]);
      rememberSent(dedupeKey);
    }
    return sent;
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "DM failed",
    };
  }
}

/**
 * Pick the recipient for a DM send. The verified peer wins; a caller value
 * is accepted only when it agrees or when the platform exposed no peer.
 */
export function resolveDmRecipient(
  verifiedPeerId: string,
  requestedPeerId: string,
): { ok: true; peerId: string } | { ok: false; error: string } {
  const verified = verifiedPeerId.trim();
  const requested = requestedPeerId.trim();
  if (verified) {
    if (requested && requested !== verified) {
      return {
        ok: false,
        error: "peerId does not match the recipient of this conversation.",
      };
    }
    return { ok: true, peerId: verified };
  }
  return { ok: true, peerId: requested };
}

/** Connected accounts for inbox filter chips (comments or DMs). */
export type InboxAccountRow = {
  id: string;
  platform: string;
  username: string | null;
  profileImageUrl: string | null;
  missingScopes: string[];
};

export async function listInboxAccounts(input: {
  mode?: unknown;
}): Promise<InboxAccountRow[]> {
  const ws = await requireWorkspaceSession("view_inbox");
  if (!ws.ok) throw rpcHttpError(ws.error, ws.statusCode);
  return listInboxAccountsForScope(ws.ctx, input);
}

export async function listInboxAccountsForScope(
  ctx: InboxScope,
  input: { mode?: unknown },
): Promise<InboxAccountRow[]> {
  const feature =
    input.mode === "dms" ? ("inboxDms" as const) : ("inboxComments" as const);
  const rows = await listActiveConnectedAccounts(ctx);

  return rows
    .filter((r) => isPlatformLive(feature, r.platform))
    .map((r) => ({
      id: r.id,
      platform: r.platform,
      username: r.username,
      profileImageUrl: r.profileImageUrl,
      missingScopes:
        feature === "inboxDms"
          ? missingDmScopes(r.platform, r.scopes)
          : missingInboxScopes(r.platform, r.scopes),
    }));
}
