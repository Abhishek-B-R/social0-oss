/**
 * Auto-Plug and Auto-Repost act as the publication's X account. A Teams move
 * leaves the post (and its publication) in the old workspace, so the lookup
 * must also require the account to still be in the caller's workspace, or a
 * member there could set either up as an account moved out of their reach.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const h = vi.hoisted(() => ({ where: [] as unknown[], results: [] as unknown[][] }));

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

vi.mock("@/db", () => ({ db: { select: () => chain(h.results.shift() ?? []) } }));
vi.mock("@/lib/plan-limits", () => ({
  checkAutoPlugAllowed: async () => true,
  checkResurfaceAllowed: async () => true,
}));
vi.mock("@/lib/workspace/session", () => ({ requireWorkspaceSession: vi.fn() }));

import {
  createAutoPlugForScope,
  createResurfaceScheduleForScope,
} from "../services/resurface.js";

const WS = {
  ok: true as const,
  ctx: { resourceUserId: "owner", workspaceId: "w1", actorUserId: "member" },
} as never;

const dialect = new PgDialect();
/** The X-publication lookup: the query that reads `connected_accounts.platform`. */
function accountLookupSql(): string {
  return h.where
    .map((w) => dialect.sqlToQuery(w as SQL).sql)
    .filter((s) => s.includes('"connected_accounts"."platform"'))
    .at(-1)!;
}

beforeEach(() => {
  h.where = [];
  h.results = [
    [{ id: "post1", userId: "owner", status: "published" }],
    [{ publishedAt: new Date() }],
  ];
});

describe("auto features only use an account still in the workspace", () => {
  it("createAutoPlug", async () => {
    await createAutoPlugForScope(WS, "post1", null, {
      metricType: "likes",
      threshold: 1,
      plugComment: "hi",
    });
    expect(accountLookupSql()).toContain('"connected_accounts"."workspace_id" = $');
  });

  it("createResurfaceSchedule", async () => {
    await createResurfaceScheduleForScope(WS, "post1", "x", 4, 2, null);
    expect(accountLookupSql()).toContain('"connected_accounts"."workspace_id" = $');
  });
});
