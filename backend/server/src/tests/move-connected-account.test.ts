/**
 * Moving an account to another workspace (or owner) rewrites only
 * `connected_accounts`. Posts left in the source workspace still had pending
 * deliveries through it, so a member there could publish (or the cron could
 * publish) as an account that had been moved out of their reach. The move
 * must settle those deliveries: fail the scheduled ones with a reason (and
 * finalize their posts) and drop the account from drafts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const h = vi.hoisted(() => ({
  pending: [] as { id: string; postId: string; userId: string; postStatus: string }[],
  updates: [] as { values: Record<string, unknown> }[],
  deletes: [] as unknown[],
  where: [] as unknown[],
  finalize: vi.fn(),
}));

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

vi.mock("../db/index.js", () => {
  const tx = {
    select: () => chain(h.pending),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        h.updates.push({ values });
        return chain([]);
      },
    }),
    delete: (t: unknown) => {
      h.deletes.push(t);
      return chain([]);
    },
  };
  return { db: { transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) } };
});
vi.mock("../publish/finalize-post.js", () => ({
  maybeFinalizePostPublish: h.finalize,
}));

import {
  ACCOUNT_MOVED_ERROR,
  moveConnectedAccountRow,
} from "../lib/delete-connected-account.js";
import { postPublications } from "../db/schema.js";

const dialect = new PgDialect();

beforeEach(() => {
  vi.clearAllMocks();
  h.pending = [];
  h.updates = [];
  h.deletes = [];
  h.where = [];
});

describe("moveConnectedAccountRow", () => {
  it("fails pending deliveries of posts left behind and finalizes them", async () => {
    h.pending = [
      { id: "pub1", postId: "post1", userId: "owner", postStatus: "scheduled" },
    ];

    await moveConnectedAccountRow("acct1", { userId: "owner", workspaceId: "w2" });

    expect(h.updates.map((u) => u.values)).toContainEqual(
      expect.objectContaining({ workspaceId: "w2", userId: "owner" }),
    );
    expect(h.updates.map((u) => u.values)).toContainEqual(
      expect.objectContaining({ status: "failed", lastError: ACCOUNT_MOVED_ERROR }),
    );
    expect(h.finalize).toHaveBeenCalledWith("post1", "owner");
  });

  it("drops the account from drafts left behind instead of failing them", async () => {
    h.pending = [{ id: "pub2", postId: "draft1", userId: "owner", postStatus: "draft" }];

    await moveConnectedAccountRow("acct1", { userId: "owner", workspaceId: null });

    expect(h.deletes).toEqual([postPublications]);
    expect(h.updates.map((u) => u.values)).not.toContainEqual(
      expect.objectContaining({ status: "failed" }),
    );
    expect(h.finalize).not.toHaveBeenCalled();
  });

  it("only touches posts outside the destination scope", async () => {
    await moveConnectedAccountRow("acct1", { userId: "owner", workspaceId: "w2" });

    const rendered = h.where
      .map((w) => dialect.sqlToQuery(w as SQL).sql)
      .find((s) => s.includes('"posts"."workspace_id"'));
    expect(rendered).toMatch(/is not distinct from/i);
    expect(rendered).toMatch(/not \(/i);
  });
});
