import type { InboxComment } from "./types.js";

/**
 * Thread root of `commentId` (walks `parentId` up). YouTube and Instagram only
 * accept a top-level comment as the reply parent, and a YouTube mention-nested
 * reply can sit several levels deep in our model.
 */
export function commentThreadRoot(
  comments: InboxComment[],
  commentId: string,
): { rootId: string; target: InboxComment | undefined } {
  const byId = new Map(comments.map((c) => [c.id, c]));
  const target = byId.get(commentId);
  let rootId = commentId;
  const seen = new Set<string>();
  for (let c = target; c?.parentId && !seen.has(c.id); c = byId.get(c.parentId)) {
    seen.add(c.id);
    rootId = c.parentId;
  }
  return { rootId, target };
}

/**
 * Reply target for platforms that only parent under a top-level comment.
 * A reply to a child gets the child's `@handle` so the conversation still
 * reads (and re-nests on read) as an answer to that person.
 */
export function topLevelReplyTarget(
  platform: string,
  comments: InboxComment[] | undefined,
  commentId: string,
  text: string,
): { commentId: string; text: string } {
  if ((platform !== "youtube" && platform !== "instagram") || !comments) {
    return { commentId, text };
  }
  const { rootId, target } = commentThreadRoot(comments, commentId);
  if (rootId === commentId) return { commentId, text };
  const handle = target?.authorHandle?.replace(/^@/, "").trim();
  const mention = handle ? `@${handle}` : "";
  const needsMention =
    platform === "youtube" &&
    mention &&
    !text.trim().toLowerCase().startsWith(mention.toLowerCase());
  return {
    commentId: rootId,
    text: needsMention ? `${mention} ${text.trim()}` : text,
  };
}
