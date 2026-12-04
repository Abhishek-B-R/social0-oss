import { and, eq, gte, like, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { getValidToken } from "./token-refresh.js";
import { connectedAccounts, postPublications, posts } from "../db/schema.js";
import { TIKTOK_UNCONFIRMED_ERROR } from "./publish-platforms/tiktok.js";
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

/** Post status from its publications, the same rule the publish workers use. */
async function refreshPostStatus(postId: string): Promise<void> {
  const [c] = await db
    .select({
      total: sql<number>`count(*)::int`,
      published: sql<number>`count(*) filter (where ${postPublications.status} = 'published')::int`,
      failed: sql<number>`count(*) filter (where ${postPublications.status} = 'failed')::int`,
    })
    .from(postPublications)
    .where(eq(postPublications.postId, postId));
  if (!c || c.total === 0 || c.published + c.failed < c.total) return;
  const status = c.published === 0 ? "failed" : c.failed === 0 ? "published" : "partial";
  await db.update(posts).set({ status, updatedAt: new Date() }).where(eq(posts.id, postId));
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
      stored: postPublications.platformPostId,
      accountId: postPublications.connectedAccountId,
    })
    .from(postPublications)
    .innerJoin(connectedAccounts, eq(connectedAccounts.id, postPublications.connectedAccountId))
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
        await db
          .update(postPublications)
          .set({
            status: "published",
            lastError: null,
            publishedAt: new Date(),
            platformPostId: storedTikTokPostId({ publishId, publicIds: s.publicIds }),
            updatedAt: new Date(),
          })
          // Only if nothing else changed it meanwhile (a manual retry).
          .where(and(eq(postPublications.id, row.id), eq(postPublications.status, "failed")));
        await refreshPostStatus(row.postId);
        published++;
      } else if (decision === "failed") {
        // Replace "may still appear" with TikTok's actual answer, and stop re-checking.
        await db
          .update(postPublications)
          .set({
            lastError: `TikTok rejected the video${s.failReason ? ` (${s.failReason})` : ""}.`,
            updatedAt: new Date(),
          })
          .where(eq(postPublications.id, row.id));
        failed++;
      }
    } catch (err) {
      console.warn("[tiktok-reconcile] check failed", row.id, String(err));
    }
  }
  return { checked: rows.length, published, failed };
}
