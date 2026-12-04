import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { connectedAccounts, postPublications } from "../db/schema.js";

export type PublishOutcomeRow = {
  platform: string;
  status: string | null;
  lastError: string | null;
};

export type PublishHealth = {
  windowMinutes: number;
  finished: number;
  failed: number;
  failureRate: number;
  /** Deliveries still "publishing" after 20 minutes: something is wedged. */
  stuck: number;
  topErrors: { platform: string; error: string; count: number }[];
  /** True when the owner should get an alert. */
  alert: boolean;
};

/** Alert when at least this many deliveries failed in the window... */
export const ALERT_MIN_FAILURES = 5;
/** ...and they are at least this share of finished deliveries. */
export const ALERT_MIN_RATE = 0.3;

/** Pure: summarise the window's outcomes. */
export function assessPublishHealth(
  rows: PublishOutcomeRow[],
  stuck: number,
  windowMinutes: number,
): PublishHealth {
  const finished = rows.filter((r) => r.status === "published" || r.status === "failed");
  const failedRows = finished.filter((r) => r.status === "failed");
  const counts = new Map<string, { platform: string; error: string; count: number }>();
  for (const r of failedRows) {
    // Group "the same" error: first 120 chars, numbers stripped (ids, counts).
    const error = (r.lastError ?? "Unknown error").replace(/\d+/g, "#").slice(0, 120);
    const key = `${r.platform}|${error}`;
    const hit = counts.get(key) ?? { platform: r.platform, error, count: 0 };
    hit.count++;
    counts.set(key, hit);
  }
  const failed = failedRows.length;
  const failureRate = finished.length ? failed / finished.length : 0;
  return {
    windowMinutes,
    finished: finished.length,
    failed,
    failureRate: Math.round(failureRate * 100) / 100,
    stuck,
    topErrors: [...counts.values()].sort((a, b) => b.count - a.count).slice(0, 5),
    alert: (failed >= ALERT_MIN_FAILURES && failureRate >= ALERT_MIN_RATE) || stuck >= 3,
  };
}

export async function getPublishHealth(
  windowMinutes = 60,
): Promise<PublishHealth & { stuckAllTime: number; oldestStuck: string | null }> {
  const since = new Date(Date.now() - windowMinutes * 60_000);
  const stuckBefore = new Date(Date.now() - 20 * 60_000);
  const rows = await db
    .select({
      platform: sql<string>`coalesce(${connectedAccounts.platform}::text, 'unknown')`,
      status: postPublications.status,
      lastError: postPublications.lastError,
    })
    .from(postPublications)
    .leftJoin(connectedAccounts, eq(connectedAccounts.id, postPublications.connectedAccountId))
    .where(
      and(
        gte(postPublications.updatedAt, since),
        inArray(postPublications.status, ["published", "failed"]),
      ),
    );
  // Recent stuck rows only: old leftovers would keep the alert on forever.
  const stuckSince = new Date(Date.now() - 24 * 60 * 60_000);
  const [stuckRow] = await db
    .select({
      recent: sql<number>`count(*) filter (where ${postPublications.updatedAt} >= ${stuckSince})::int`,
      all: sql<number>`count(*)::int`,
      oldest: sql<string | null>`min(${postPublications.updatedAt})::text`,
    })
    .from(postPublications)
    .where(
      and(eq(postPublications.status, "publishing"), lt(postPublications.updatedAt, stuckBefore)),
    );
  return {
    ...assessPublishHealth(rows, stuckRow?.recent ?? 0, windowMinutes),
    stuckAllTime: stuckRow?.all ?? 0,
    oldestStuck: stuckRow?.oldest ?? null,
  };
}
