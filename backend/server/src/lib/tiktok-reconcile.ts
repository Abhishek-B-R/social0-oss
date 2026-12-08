import { and, eq, gte, like } from "drizzle-orm";
import { db } from "../db/index.js";
import { getValidToken } from "./token-refresh.js";
import { connectedAccounts, postPublications, posts } from "../db/schema.js";
import { TIKTOK_UNCONFIRMED_ERROR } from "./publish-platforms/tiktok.js";
import {
  POST_FINALIZED_KEY,
  PUBLISH_WEBHOOK_SENT_KEY,
  releasePostMetadataKey,
} from "./post-metadata-claim.js";
import { maybeFinalizePostPublish } from "../publish/finalize-post.js";
import {
  parseTikTokJson,
  storedTikTokPostId,
  tiktokPublishIdFromStored,
} from "./tiktok-post-id.js";

/**
 * TikTok publishes it never confirmed within 5 minutes are marked failed with
 * their publish id kept. TikTok often finishes later, so this asks again for
 * up to 48 hours and turns the ones that went live into "published" (and the
 * post into published/partial), so users aren't told a live video failed.
 */
const LOOKBACK_MS = 48 * 60 * 60 * 1000;
const BATCH = 20;

export type TikTokStatus = { status?: string; publicIds?: unknown; failReason?: string };

export type ReconcileDecision = "published" | "failed" | "wait";

/** Pure: what a TikTok status means for an unconfirmed publication. */
export function decideTikTokReconcile(s: TikTokStatus): ReconcileDecision {
  if (s.status === "PUBLISH_COMPLETE" || s.status === "SEND_TO_USER_INBOX") return "published";
  if (s.status === "FAILED") return "failed";
  return "wait";
}

async function fetchStatus(publishId: string, token: string): Promise<TikTokStatus> {
  const res = await fetch("https://open.tiktokapis.com/v2/post/publish/status/fetch/", {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ publish_id: publishId }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  const body = (text ? parseTikTokJson(text) : {}) as {
    data?: { status?: string; fail_reason?: string; publicaly_available_post_id?: unknown };
  };
  return {
    status: body.data?.status,
    publicIds: body.data?.publicaly_available_post_id,
    failReason: body.data?.fail_reason,
  };
}

/**
 * The video went live after its post was finalized as failed (or partial).
 * Finalize again so the post status, queue row and outcome webhook follow.
 * Only the webhook latch is re-armed: subscribers heard post.failed and must
 * now hear post.published. The failure email latch stays held, so a partial
 * post does not email the same failure twice. The finalized marker is cleared
 * too, so if this finalize dies part way the unfinalized-post sweep redoes it.
 */
async function refinalizeAfterLatePublish(postId: string, userId: string): Promise<void> {
  await releasePostMetadataKey(postId, PUBLISH_WEBHOOK_SENT_KEY);
  await releasePostMetadataKey(postId, POST_FINALIZED_KEY);
  await maybeFinalizePostPublish(postId, userId);
}

export async function reconcileTikTokUnconfirmed(): Promise<{
  checked: number;
  published: number;
  failed: number;
}> {
  const rows = await db
    .select({
      id: postPublications.id,
      postId: postPublications.postId,
      userId: posts.userId,
      stored: postPublications.platformPostId,
      accountId: postPublications.connectedAccountId,
    })
    .from(postPublications)
    .innerJoin(connectedAccounts, eq(connectedAccounts.id, postPublications.connectedAccountId))
    .innerJoin(posts, eq(posts.id, postPublications.postId))
    .where(
      and(
        eq(connectedAccounts.platform, "tiktok"),
        eq(postPublications.status, "failed"),
        eq(postPublications.lastError, TIKTOK_UNCONFIRMED_ERROR),
        like(postPublications.platformPostId, "ttpub:%"),
        gte(postPublications.updatedAt, new Date(Date.now() - LOOKBACK_MS)),
      ),
    )
    .limit(BATCH);

  let published = 0;
  let failed = 0;
  for (const row of rows) {
    const publishId = tiktokPublishIdFromStored(row.stored);
    if (!publishId || !row.accountId) continue;
    try {
      const token = await getValidToken(row.accountId, "tiktok");
      const s = await fetchStatus(publishId, token);
      const decision = decideTikTokReconcile(s);
      if (decision === "published") {
        const moved = await db
          .update(postPublications)
          .set({
            status: "published",
            lastError: null,
            publishedAt: new Date(),
            platformPostId: storedTikTokPostId({ publishId, publicIds: s.publicIds }),
            updatedAt: new Date(),
          })
          // Only if nothing else changed it meanwhile (a manual retry, or an
          // overlapping run), and only the run that moved it finalizes.
          .where(and(eq(postPublications.id, row.id), eq(postPublications.status, "failed")))
          .returning({ id: postPublications.id });
        if (moved.length === 0) continue;
        published++;
        await refinalizeAfterLatePublish(row.postId, row.userId);
      } else if (decision === "failed") {
        // Replace "may still appear" with TikTok's actual answer, and stop re-checking.
        await db
          .update(postPublications)
          .set({
            lastError: `TikTok rejected the video${s.failReason ? ` (${s.failReason})` : ""}.`,
            updatedAt: new Date(),
          })
          // A retry may have taken the row since it was read.
          .where(and(eq(postPublications.id, row.id), eq(postPublications.status, "failed")));
        failed++;
      }
    } catch (err) {
      console.warn("[tiktok-reconcile] check failed", row.id, String(err));
    }
  }
  return { checked: rows.length, published, failed };
}
