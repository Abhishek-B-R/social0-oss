import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  claimPostMetadataKey,
  markPostFinalized,
  PUBLISH_WEBHOOK_SENT_KEY,
  releasePostMetadataKey,
} from "../lib/post-metadata-claim.js";
import {
  connectedAccounts,
  postPublications,
  posts,
  queuedPosts,
} from "../db/schema.js";
import { maybeSendPostFailureEmail } from "../lib/post-failure-email.js";
import { setupBulkAutoFeaturesAfterPublish } from "./bulk-auto-features.js";
import {
  deliverUserWebhookEvent,
  hasWebhookSubscriberFor,
  type WebhookEvent,
} from "../lib/user-webhook-delivery.js";

async function loadPublicationRows(postId: string) {
  return db
    .select({
      status: postPublications.status,
      // A disconnected account leaves a failed row with no account: keep it, so
      // the failure still counts (email, webhook, partial status).
      platform: sql<string>`coalesce(${connectedAccounts.platform}::text, 'disconnected account')`,
      platformUsername: connectedAccounts.platformUsername,
      connectedAccountId: connectedAccounts.id,
      lastError: postPublications.lastError,
    })
    .from(postPublications)
    .leftJoin(
      connectedAccounts,
      eq(postPublications.connectedAccountId, connectedAccounts.id),
    )
    // Only a failed row may lack its account; an old pending orphan stays ignored.
    .where(
      and(
        eq(postPublications.postId, postId),
        or(
          isNotNull(connectedAccounts.id),
          eq(postPublications.status, "failed"),
        ),
      ),
    );
}

/**
 * One publish webhook per publish attempt. Platform jobs run concurrently (CF
 * Queues fans out per platform), so the last two to finish can both see every
 * row terminal and both try to emit. A Retry starts a new attempt and re-arms
 * the claim (`rearmPublishOutcomeClaims`, called from `executePublish`).
 */
function claimPublishWebhook(postId: string): Promise<boolean> {
  return claimPostMetadataKey(postId, PUBLISH_WEBHOOK_SENT_KEY);
}

/** Nothing was attempted — let the next finalize pass try again. */
function releasePublishWebhookClaim(postId: string): Promise<void> {
  return releasePostMetadataKey(postId, PUBLISH_WEBHOOK_SENT_KEY);
}

/**
 * Emit post.published / post.failed when every platform row is terminal.
 *
 * Awaits the HTTP delivery. The Cloudflare publish worker runs this from a
 * queue consumer, and a promise left in flight when that handler resolves is
 * cancelled with the isolate — a fire-and-forget send never leaves the edge.
 * Delivery failures are logged, never rethrown: a customer's endpoint being
 * down must not fail the publish that already succeeded.
 */
export async function emitPublishWebhooksForPost(
  postId: string,
  userId: string,
): Promise<void> {
  const pubs = await loadPublicationRows(postId);

  if (
    pubs.some(
      (p) => p.status === "pending" || p.status === "publishing",
    )
  ) {
    return;
  }

  const succeeded = pubs.filter((p) => p.status === "published").length;
  const failed = pubs.filter((p) => p.status === "failed").length;
  if (pubs.length === 0) return;

  const overallStatus =
    succeeded === 0 ? "failed" : failed === 0 ? "published" : "partial";

  const webhookData = {
    post_id: postId,
    status: overallStatus,
    platforms: pubs.map((p) => ({
      platform: p.platform,
      status: p.status,
      connected_account_id: p.connectedAccountId,
      error: p.lastError ?? null,
    })),
  };

  let type: WebhookEvent | null = null;
  if (overallStatus === "published" || overallStatus === "partial") {
    type = "post.published";
  } else if (overallStatus === "failed") {
    type = "post.failed";
  }
  if (!type) return;

  // Check before claiming: the claim writes post metadata, and most users have
  // no webhooks at all.
  if (!(await hasWebhookSubscriberFor(userId, type))) return;
  if (!(await claimPublishWebhook(postId))) return;

  try {
    await deliverUserWebhookEvent(userId, type, webhookData);
  } catch (err) {
    // Nothing left the process (the subscription lookup itself failed), so
    // hand the claim back rather than swallowing the event entirely.
    console.error("[finalize-post] webhook delivery failed", postId, err);
    await releasePublishWebhookClaim(postId).catch((releaseErr) =>
      console.error(
        "[finalize-post] failed to release webhook claim",
        postId,
        releaseErr,
      ),
    );
  }
}

/**
 * After per-platform jobs finish, update aggregate post status and notify user.
 *
 * Idempotent and claim-guarded, so it is safe to run again for a post it has
 * already finalized. Its last step marks the post finalized
 * (`POST_FINALIZED_KEY`): a post that reached a terminal status without that
 * mark is one whose finalize never ran or died part way, and the background
 * worker's unfinalized-post sweep asks for it again.
 */
export async function maybeFinalizePostPublish(
  postId: string,
  userId: string,
): Promise<void> {
  const pubs = await loadPublicationRows(postId);

  if (
    pubs.some(
      (p) => p.status === "pending" || p.status === "publishing",
    )
  ) {
    return;
  }

  const succeeded = pubs.filter((p) => p.status === "published").length;
  const failed = pubs.filter((p) => p.status === "failed").length;
  if (pubs.length === 0) return;

  const overallStatus =
    succeeded === 0 ? "failed" : failed === 0 ? "published" : "partial";

  await db
    .update(posts)
    .set({ status: overallStatus, updatedAt: new Date() })
    .where(and(eq(posts.id, postId), eq(posts.userId, userId)));

  await db
    .update(queuedPosts)
    .set({
      status: overallStatus === "failed" ? "failed" : "done",
    })
    .where(
      and(
        eq(queuedPosts.postId, postId),
        eq(queuedPosts.userId, userId),
        eq(queuedPosts.status, "processing"),
      ),
    );

  // Auto-Repost / Auto-Plug saved with the post. Every publish path ends here,
  // including the per-platform jobs a scheduled post runs as. Awaited: on the
  // CF worker an unawaited insert dies with the isolate. Never throws.
  await setupBulkAutoFeaturesAfterPublish({
    postId,
    userId,
    publications: pubs,
  });

  const failedList = pubs.filter((p) => p.status === "failed");
  if (failedList.length > 0) {
    await maybeSendPostFailureEmail({
      userId,
      postId,
      failures: failedList.map((f) => ({
        platform: f.platform,
        platformUsername: f.platformUsername,
        error: f.lastError,
      })),
    });
  }

  await emitPublishWebhooksForPost(postId, userId);

  // Last, so a finalize that threw above leaves the post unmarked for the
  // sweep to retry. Every side effect above is claimed once per attempt.
  await markPostFinalized(postId);
}
