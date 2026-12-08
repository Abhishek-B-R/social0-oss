/**
 * Dispatch must only publish through an account that still lives in the
 * post's workspace. A Teams move rewrites only `connected_accounts`, and the
 * owner check alone let a member of the old workspace (or the cron) publish
 * as an account that had been moved out of it.
 */
import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const h = vi.hoisted(() => ({ where: [] as unknown[], calls: 0 }));

function chain(result: unknown): unknown {
  const p = Promise.resolve(result);
  const proxy: unknown = new Proxy(p, {
    get(t, prop) {
      if (prop === "then" || prop === "catch" || prop === "finally") {
        return (t[prop as "then"] as (...a: unknown[]) => unknown).bind(t);
      }
      if (prop === "where") return (w: unknown) => (h.where.push(w), proxy);
      return () => proxy;
    },
  });
  return proxy;
}

vi.mock("../db/index.js", () => ({
  db: {
    select: () => (h.calls++ === 0 ? chain([{ id: "post1" }]) : chain([])),
  },
}));

import { loadPublicationTargets } from "../lib/publish-load-targets.js";

describe("loadPublicationTargets", () => {
  it("requires the account to be in the post's workspace", async () => {
    await loadPublicationTargets({ postId: "post1", userId: "owner" } as never);
    const sqlText = new PgDialect().sqlToQuery(h.where[1] as SQL).sql;
    expect(sqlText).toMatch(
      /"connected_accounts"\."workspace_id" is not distinct from "posts"\."workspace_id"/,
    );
  });
});
