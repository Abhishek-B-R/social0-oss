import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  connectedAccounts,
  postPublications,
  posts,
} from "../db/schema.js";
import { maybeFinalizePostPublish } from "../publish/finalize-post.js";

export const ACCOUNT_DISCONNECTED_ERROR =
  "Account was disconnected before this post published";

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
