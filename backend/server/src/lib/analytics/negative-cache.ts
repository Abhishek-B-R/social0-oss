/**
 * Short-lived caching of failed analytics reads.
 *
 * `shouldCachePlatformRead` refuses anything with `status: "error" |
 * "scope_missing"` so a reconnect is never hidden behind a stale entry. That
 * also meant a deleted post, a dead token or a flaky endpoint was re-sent to
 * the platform on every page load (Facebook: up to 3 sequential calls per
 * post). Wrapping the failure in an envelope without a `status` key lets the
 * existing cache store it for the platform's normal analytics TTL (3-5 min).
 *
 * Real missing-scope failures stay uncached on purpose: the user fixes those
 * by reconnecting and expects the next read to see it. A dead token
 * (`token_expired`) is cached: the account id is unchanged by a reconnect, but
 * the hint is cheap and the TTL is minutes.
 */

import { TOKEN_EXPIRED_MARKER } from "../platform-auth-errors.js";
import type { PlatformFetchResult } from "./fetch-platform-metrics.js";

export type CachedAnalyticsRead =
  | PlatformFetchResult
  | { negativeResult: PlatformFetchResult; negative: true };

export function isCacheableNegative(r: PlatformFetchResult): boolean {
  if (r.status === "error") return true;
  return (
    r.status === "scope_missing" &&
    r.missingScopes?.length === 1 &&
    r.missingScopes[0] === TOKEN_EXPIRED_MARKER
  );
}

/** Wrap a failure so the shared cache stores it; successes pass through. */
export function toCachedRead(r: PlatformFetchResult): CachedAnalyticsRead {
  return isCacheableNegative(r) ? { negativeResult: r, negative: true } : r;
}

export function fromCachedRead(data: CachedAnalyticsRead): PlatformFetchResult {
  return "negativeResult" in data ? data.negativeResult : data;
}
