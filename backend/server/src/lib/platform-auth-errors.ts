/**
 * Classify "the token itself is dead" failures from platform APIs.
 *
 * A revoked or expired OAuth token comes back as a raw 401 (X: "Request
 * failed with code 401", Google: "Invalid Credentials"). Without this, that
 * surfaced as a generic fetch error that scripts and the dashboard treated
 * as a transient blip and retried forever. Mapping it to `scope_missing`
 * with a marker "scope" routes it through the existing reconnect path
 * (chip badge, banner, CLI/MCP "Reconnect needed") the same way a missing
 * OAuth scope does.
 */

/**
 * Marker placed in `missingScopes` when the token is expired or revoked
 * rather than short one scope. Consumers only check `missingScopes.length`;
 * the value is here so an API client can tell the two cases apart.
 */
export const TOKEN_EXPIRED_MARKER = "token_expired";

/**
 * Message shapes of a dead token. Meta (Facebook / Instagram / Threads)
 * answers a dead token with HTTP 400 + OAuthException code 190, so the
 * message is all publishers keep: "Error validating access token: Session
 * has expired on ...", "... The session has been invalidated because the
 * user changed their password ...", "... The user has not authorized
 * application ...", "Invalid OAuth access token - Cannot parse access token".
 * TikTok sends "The access token is invalid or not found in the request."
 * (code `access_token_invalid`).
 */
const AUTH_MESSAGE_RE =
  /\b401\b|unauthori[sz]ed|invalid or expired token|invalid credentials|could not authenticate|token (?:has )?expired|invalid_token|invalid access token|authentication (?:credentials|failed)|not authenticated|error validating access token|invalid oauth (?:2\.0 )?access token|session has (?:expired|been invalidated)|has not authori[sz]ed application|access[ _]token[ _](?:is )?invalid|access_token_invalid/i;

/**
 * A refresh that failed in `getValidToken` (shared token-refresh.ts /
 * youtube-token.ts): "Failed to refresh YouTube token. Please reconnect your
 * account from Connections.", "TikTok refresh failed. Please reconnect your
 * account.", "No refresh token available. Please reconnect ...". These come
 * from the token step, before any platform API call, so no status code is
 * attached; the message is the only signal. Each one already tells the user
 * to reconnect, so the reconnect path is what they must trigger.
 */
const TOKEN_REFRESH_FAILED_RE =
  /\b(?:failed to refresh \w+ token|refresh failed|no refresh token available)\b[\s\S]*\breconnect\b/i;

/** Meta Graph `error.code` for a dead / invalid token (all subcodes: 458, 463, 467...). */
const GRAPH_TOKEN_ERROR_CODE = 190;

/** TikTok `error.code` strings that mean the access token is dead. */
const TIKTOK_AUTH_ERROR_CODES = new Set(["access_token_invalid", "access_token_expired"]);

/** `{ error: { code, message } }` bodies (Graph, TikTok). */
function bodyError(e: unknown): { code?: unknown; message?: string } {
  if (!e || typeof e !== "object") return {};
  const err = (e as { error?: unknown }).error;
  return err && typeof err === "object" ? (err as { code?: unknown; message?: string }) : {};
}

/** X API v1.1/v2 error codes that mean the user token is no longer valid. */
const X_AUTH_ERROR_CODES = new Set([32, 89, 215]);

function statusOf(e: unknown): number | undefined {
  if (!e || typeof e !== "object") return undefined;
  const o = e as Record<string, unknown>;
  if (typeof o.code === "number" && o.code >= 100 && o.code < 600) return o.code;
  if (typeof o.status === "number") return o.status;
  const r = o.response as { status?: number } | undefined;
  if (typeof r?.status === "number") return r.status;
  return undefined;
}

function xErrorCodes(e: unknown): number[] {
  if (!e || typeof e !== "object") return [];
  const o = e as { data?: { errors?: Array<{ code?: unknown }> }; errors?: Array<{ code?: unknown }> };
  const list = o.data?.errors ?? o.errors ?? [];
  return list
    .map((x) => x?.code)
    .filter((c): c is number => typeof c === "number");
}

/**
 * True when the failure means the stored token no longer authenticates.
 * Accepts a thrown error, a `{ status }`-shaped response, or a plain message.
 */
export function isPlatformAuthError(e: unknown, status?: number): boolean {
  const code = status ?? statusOf(e);
  if (code === 401) return true;
  if (xErrorCodes(e).some((c) => X_AUTH_ERROR_CODES.has(c))) return true;
  const be = bodyError(e);
  if (be.code === GRAPH_TOKEN_ERROR_CODE) return true;
  if (typeof be.code === "string" && TIKTOK_AUTH_ERROR_CODES.has(be.code)) return true;
  const message =
    typeof e === "string"
      ? e
      : e instanceof Error
        ? e.message
        : typeof be.message === "string"
          ? be.message
          : "";
  return AUTH_MESSAGE_RE.test(message) || TOKEN_REFRESH_FAILED_RE.test(message);
}

/** Copy shown next to the reconnect hint for an expired token. */
export function expiredTokenMessage(platformLabel: string): string {
  return `${platformLabel} session expired or was revoked - reconnect the account.`;
}
