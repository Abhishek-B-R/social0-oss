import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  connectedAccounts,
  postPublications,
  posts,
} from "../db/schema.js";
import { maybeFinalizePostPublish } from "../publish/finalize-post.js";

export const ACCOUNT_DISCONNECTED_ERROR =
  "Account was disconnected before this post published";

export const ACCOUNT_MOVED_ERROR =
  "Account was moved to another workspace before this post published";

/**
 * Delete a connected account without orphaning its undelivered publications.
 *
 * `post_publications.connected_account_id` is ON DELETE SET NULL, and dispatch
 * and finalize join through the account, so a `pending` row that lost its
 * account would stay pending and invisible forever (the post would finalize
 * as published with that platform silently skipped). Fail those rows in the
 * same transaction, then finalize their posts so a post with nothing left to
 * send gets its failure reason, email and webhook; a post with other live
 * targets finalizes when they finish. `publishing` rows are in flight and
 * `published` ones are history: neither is touched.
 */
export async function deleteConnectedAccount(accountId: string): Promise<void> {
  const affected = await db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: postPublications.id, postId: posts.id, userId: posts.userId })
      .from(postPublications)
      .innerJoin(posts, eq(postPublications.postId, posts.id))
      .where(
        and(
          eq(postPublications.connectedAccountId, accountId),
          eq(postPublications.status, "pending"),
          inArray(posts.status, ["scheduled", "publishing"]),
        ),
      );
    if (rows.length > 0) {
      await tx
        .update(postPublications)
        .set({
          status: "failed",
          lastError: ACCOUNT_DISCONNECTED_ERROR,
          updatedAt: new Date(),
        })
        .where(
          and(
            inArray(
              postPublications.id,
              rows.map((r) => r.id),
            ),
            eq(postPublications.status, "pending"),
          ),
        );
    }
    await tx.delete(connectedAccounts).where(eq(connectedAccounts.id, accountId));
    return rows;
  });

  const seen = new Set<string>();
  for (const { postId, userId } of affected) {
    if (seen.has(postId)) continue;
    seen.add(postId);
    try {
      await maybeFinalizePostPublish(postId, userId);
    } catch (err) {
      // The account is already gone; the background worker's unfinalized sweep retries.
      console.error("[disconnect] finalize failed", postId, err);
    }
  }
}

/**
 * Move an account to another workspace (and possibly owner) without leaving
 * deliveries behind that still publish through it.
 *
 * Posts stay where they are, and dispatch used to check only the owner, so a
 * member of the old workspace could still publish (or the cron would publish)
 * as an account moved out of their reach. In the move's transaction, pending
 * deliveries of posts outside the destination are failed (scheduled or
 * publishing posts, which are then finalized so they get a reason, email and
 * webhook) or dropped (drafts: the account is simply no longer selectable
 * there, as the edit path already enforces).
 */
export async function moveConnectedAccountRow(
  accountId: string,
  dest: { userId: string; workspaceId: string | null },
): Promise<void> {
  const failed = await db.transaction(async (tx) => {
    await tx
      .update(connectedAccounts)
      .set({ workspaceId: dest.workspaceId, userId: dest.userId, updatedAt: new Date() })
      .where(eq(connectedAccounts.id, accountId));

    const rows = await tx
      .select({
        id: postPublications.id,
        postId: posts.id,
        userId: posts.userId,
        postStatus: posts.status,
      })
      .from(postPublications)
      .innerJoin(posts, eq(postPublications.postId, posts.id))
      .where(
        and(
          eq(postPublications.connectedAccountId, accountId),
          eq(postPublications.status, "pending"),
          inArray(posts.status, ["draft", "scheduled", "publishing"]),
          sql`not (${posts.userId} = ${dest.userId} and ${posts.workspaceId} is not distinct from ${dest.workspaceId})`,
        ),
      );

    const draftRows = rows.filter((r) => r.postStatus === "draft");
    const liveRows = rows.filter((r) => r.postStatus !== "draft");
    if (draftRows.length > 0) {
      await tx.delete(postPublications).where(
        and(
          inArray(
            postPublications.id,
            draftRows.map((r) => r.id),
          ),
          eq(postPublications.status, "pending"),
        ),
      );
    }
    if (liveRows.length > 0) {
      await tx
        .update(postPublications)
        .set({ status: "failed", lastError: ACCOUNT_MOVED_ERROR, updatedAt: new Date() })
        .where(
          and(
            inArray(
              postPublications.id,
              liveRows.map((r) => r.id),
            ),
            eq(postPublications.status, "pending"),
          ),
        );
    }
    return liveRows;
  });

  const seen = new Set<string>();
  for (const { postId, userId } of failed) {
    if (seen.has(postId)) continue;
    seen.add(postId);
    try {
      await maybeFinalizePostPublish(postId, userId);
    } catch (err) {
      // The move is done; the background worker's unfinalized sweep retries.
      console.error("[account-move] finalize failed", postId, err);
    }
  }
}
