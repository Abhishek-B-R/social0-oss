/**
 * One "Post again" per source post at a time, across every place that offers
 * it (posts list row menu, post detail). The menu closes at once and nothing
 * shows until the clone request returns, so a second pick on a slow network
 * used to clone and publish the post twice: the server only checks the
 * source post, which stays `published`.
 */
const inFlight = new Set<string>();

/** Claim `postId`; returns the release function, or null when it is already running. */
export function beginPostAgain(postId: string): (() => void) | null {
  if (inFlight.has(postId)) return null;
  inFlight.add(postId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    inFlight.delete(postId);
  };
}

export function isPostAgainRunning(postId: string): boolean {
  return inFlight.has(postId);
}
