/**
 * Run an autosave after the previous one has settled. The server has no
 * version check, so two overlapping saves could land out of order and let the
 * stale one win. The returned promise never rejects; it is the new chain tail
 * (what publish waits on). `run` gets the real result via the second value.
 */
export function chainAutosave<T>(
  prev: Promise<unknown> | null,
  run: () => Promise<T>,
): { tail: Promise<unknown>; result: Promise<T> } {
  const result = (prev ?? Promise.resolve()).then(run);
  return { tail: result.catch(() => undefined), result };
}
