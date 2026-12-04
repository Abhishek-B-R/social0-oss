import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { normalizeDatabaseUrl } from "../lib/database-url.js";
import * as schema from "./schema.js";

export type Database = ReturnType<typeof createDb>["db"];

/**
 * One pooled drizzle client over the whole schema.
 *
 * The server and the background worker built this identically, differing only
 * in which env loader supplied the URL, and each hand-listed the tables to
 * register for relational queries — lists that had already fallen behind the
 * schema, so `db.query` was missing tables that exist. Passing the module
 * keeps that list from being a thing anyone has to maintain.
 */
export function createDb(databaseUrl: string): {
  db: ReturnType<typeof drizzle<typeof schema>>;
  closeDb: () => Promise<void>;
} {
  const onWorker = process.env.SOCIAL0_PUBLISH_WORKER === "1";
  const pool = new Pool({
    connectionString: normalizeDatabaseUrl(databaseUrl),
    // Workers: a socket opened in one queue message can't be used by the next
    // (it throws or hangs, which stalled lease heartbeats into "interrupted"
    // posts). One checkout per connection keeps every query in its own request;
    // Hyperdrive makes the reconnect cheap.
    ...(onWorker ? { maxUses: 1 } : { idleTimeoutMillis: 30_000, keepAlive: true }),
    connectionTimeoutMillis: 15_000,
    // A hung query must fail, not freeze the caller (heartbeats, publish writes).
    query_timeout: 60_000,
  });
  // An idle client dropped by the network emits here; unhandled, it crashes Node.
  pool.on("error", (err) => console.error("[db] idle client error:", err.message));

  return {
    db: drizzle(pool, { schema }),
    closeDb: () => pool.end(),
  };
}
