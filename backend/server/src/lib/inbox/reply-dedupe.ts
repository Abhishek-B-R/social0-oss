/**
 * Short-lived guard against sending the exact same reply twice (double-click,
 * client retry after a lost response). Only a SUCCESSFUL send is remembered, so
 * a failed attempt can always be retried.
 *
 * shortcut: per-process memory, so a retry that lands on another API instance
 * is not caught; move to Redis SET NX if that shows up in practice.
 */

import { createHash } from "node:crypto";

const WINDOW_MS = 60_000;
const MAX_ENTRIES = 2_000;
const sent = new Map<string, number>();

export const DUPLICATE_REPLY_ERROR =
  "That exact message was just sent. Wait a minute before sending it again.";

export function replyDedupeKey(parts: Array<string | null | undefined>): string {
  return createHash("sha256").update(parts.map((p) => p ?? "").join("\u0000")).digest("hex");
}

export function wasJustSent(key: string, now = Date.now()): boolean {
  const at = sent.get(key);
  if (at == null) return false;
  if (now - at > WINDOW_MS) {
    sent.delete(key);
    return false;
  }
  return true;
}

export function rememberSent(key: string, now = Date.now()): void {
  if (sent.size >= MAX_ENTRIES) {
    for (const [k, at] of sent) {
      if (now - at > WINDOW_MS) sent.delete(k);
    }
    // Still full of live entries: drop the oldest insertion.
    if (sent.size >= MAX_ENTRIES) {
      const oldest = sent.keys().next().value;
      if (oldest !== undefined) sent.delete(oldest);
    }
  }
  sent.set(key, now);
}

/** Test hook. */
export function resetReplyDedupe(): void {
  sent.clear();
}
