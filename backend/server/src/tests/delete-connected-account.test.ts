/**
 * Disconnecting an account must not orphan its undelivered publications.
 * `post_publications.connected_account_id` is ON DELETE SET NULL and dispatch /
 * finalize join through the account, so a pending row left behind is invisible
 * and the post settles as published with that platform silently skipped.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

const h = vi.hoisted(() => ({
  pending: [] as { id: string; postId: string; userId: string }[],
  updates: [] as Record<string, unknown>[],
  deletes: [] as unknown[],
  order: [] as string[],
  finalize: vi.fn(),
  leftJoin: vi.fn(),
  innerJoin: vi.fn(),
  where: vi.fn(),
}));

function chain(result: unknown): unknown {
  const p = Promise.resolve(result);
  const proxy: unknown = new Proxy(p, {
    get(t, prop) {
      if (prop === "then" || prop === "catch" || prop === "finally") {
        return (t[prop as "then"] as (...a: unknown[]) => unknown).bind(t);
      }
      if (prop === "leftJoin") return (...a: unknown[]) => (h.leftJoin(...a), proxy);
      if (prop === "innerJoin") return (...a: unknown[]) => (h.innerJoin(...a), proxy);
      if (prop === "where") return (...a: unknown[]) => (h.where(...a), proxy);
      return () => proxy;
    },
  });
  return proxy;
}

vi.mock("../db/index.js", () => {
  const tx = {
    select: () => chain(h.pending),
    update: () => ({
      set: (v: Record<string, unknown>) => {
        h.updates.push(v);
        h.order.push("fail-pubs");
        return chain([]);
      },
    }),
    delete: (t: unknown) => {
      h.deletes.push(t);
      h.order.push("delete-account");
      return chain([]);
    },
  };
  return {
    db: {
      transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
      select: () => chain([]),
    },
  };
});
vi.mock("../publish/finalize-post.js", () => ({
  maybeFinalizePostPublish: h.finalize,
}));

import {
  ACCOUNT_DISCONNECTED_ERROR,
  deleteConnectedAccount,
} from "../lib/delete-connected-account.js";

beforeEach(() => {
  vi.clearAllMocks();
  h.pending = [];
  h.updates = [];
  h.deletes = [];
  h.order = [];
  h.finalize.mockImplementation(async () => {
    h.order.push("finalize");
  });
});

describe("deleteConnectedAccount", () => {
  it("fails the account's pending publications in the delete transaction, then finalizes each post once", async () => {
    h.pending = [
      { id: "pub1", postId: "post1", userId: "u1" },
      { id: "pub2", postId: "post1", userId: "u1" },
      { id: "pub3", postId: "post2", userId: "u1" },
    ];

    await deleteConnectedAccount("acct1");

    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]).toMatchObject({
      status: "failed",
      lastError: ACCOUNT_DISCONNECTED_ERROR,
    });
    expect(h.order).toEqual([
      "fail-pubs",
      "delete-account",
      "finalize",
      "finalize",
    ]);
    expect(h.finalize).toHaveBeenCalledTimes(2);
    expect(h.finalize).toHaveBeenCalledWith("post1", "u1");
    expect(h.finalize).toHaveBeenCalledWith("post2", "u1");
  });

  it("only deletes when nothing is pending, and still succeeds if finalize throws", async () => {
    await deleteConnectedAccount("acct1");
    expect(h.updates).toHaveLength(0);
    expect(h.deletes).toHaveLength(1);
    expect(h.finalize).not.toHaveBeenCalled();

    h.pending = [{ id: "pub1", postId: "post1", userId: "u1" }];
    h.finalize.mockRejectedValueOnce(new Error("boom"));
    await expect(deleteConnectedAccount("acct1")).resolves.toBeUndefined();
  });

  it("never selects publishing or published rows, nor drafts", async () => {
    h.pending = [];
    await deleteConnectedAccount("acct1");
    const text = JSON.stringify(
      new PgDialect().sqlToQuery(h.where.mock.calls[0][0]).params,
    );
    expect(text).toContain("pending");
    expect(text).toContain("scheduled");
    expect(text).not.toContain("published");
    expect(text).not.toContain("draft");
  });
});
