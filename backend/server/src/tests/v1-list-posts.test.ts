/**
 * `GET /v1/posts` paging and filters. `Number("abc")` is NaN, and NaN went
 * through `Math.max/min` into drizzle, which then drops LIMIT and OFFSET
 * entirely: `?limit=x` returned every post in scope in one response.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockDb, seen } = vi.hoisted(() => ({
  mockDb: { select: vi.fn() },
  seen: {
    limit: [] as unknown[],
    offset: [] as unknown[],
    where: [] as unknown[],
    orderBy: [] as unknown[][],
  },
}));

vi.mock("../db/index.js", () => ({ db: mockDb }));
vi.mock("../lib/plan-limits.js", () => ({}));
vi.mock("../lib/token-refresh.js", () => ({}));
vi.mock("../lib/post-lifecycle-webhooks.js", () => ({}));
vi.mock("../lib/post-account-refs.js", () => ({}));
vi.mock("../lib/post-media-refs.js", () => ({}));
vi.mock("../services/enqueue.js", () => ({}));
vi.mock("../services/publish-enqueue.js", () => ({
  PostClaimLostError: class PostClaimLostError extends Error {},
}));

import { v1ListPosts } from "../services/v1-posts.js";

const SCOPE = { userId: "user_1", workspaceId: null, actorUserId: "user_1" };

function wire() {
  mockDb.select.mockImplementation(() => {
    const builder: Record<string, unknown> = {
      from: () => builder,
      where: (w: unknown) => {
        seen.where.push(w);
        return builder;
      },
      orderBy: (...cols: unknown[]) => {
        seen.orderBy.push(cols);
        return builder;
      },
      limit: (n: unknown) => {
        seen.limit.push(n);
        return builder;
      },
      offset: (n: unknown) => {
        seen.offset.push(n);
        return builder;
      },
      then: (resolve: (v: unknown) => unknown) => Promise.resolve([]).then(resolve),
    };
    return builder;
  });
}

const dialect = new PgDialect();
const whereSql = () => dialect.sqlToQuery(seen.where[0] as SQL);

beforeEach(() => {
  vi.clearAllMocks();
  seen.limit = [];
  seen.offset = [];
  seen.where = [];
  seen.orderBy = [];
  wire();
});

describe("v1ListPosts paging", () => {
  it("falls back to the default page size when limit/page are not numbers", async () => {
    const res = await v1ListPosts(SCOPE, { limit: Number("abc"), page: Number("x") });
    expect(seen.limit[0]).toBe(20);
    expect(seen.offset[0]).toBe(0);
    expect(res).toMatchObject({ pagination: { page: 1, limit: 20 } });
  });

  it("rounds a fractional limit instead of sending it to Postgres", async () => {
    await v1ListPosts(SCOPE, { limit: 2.5, page: 2 });
    expect(Number.isInteger(seen.limit[0])).toBe(true);
    expect(Number.isInteger(seen.offset[0])).toBe(true);
  });

  it("still caps the page size at 100", async () => {
    await v1ListPosts(SCOPE, { limit: 100000 });
    expect(seen.limit[0]).toBe(100);
  });

  it("orders by a unique tiebreak so offset pages never repeat or skip rows", async () => {
    await v1ListPosts(SCOPE, {});
    expect(seen.orderBy[0]).toHaveLength(2);
  });
});

describe("v1ListPosts filters", () => {
  it("escapes LIKE wildcards in search", async () => {
    await v1ListPosts(SCOPE, { search: "50%_off" });
    expect(whereSql().params).toContain("%50\\%\\_off%");
  });

  it("refuses an unknown status instead of failing in Postgres", async () => {
    const res = await v1ListPosts(SCOPE, { status: "bogus" });
    expect(res).toMatchObject({ ok: false });
    expect(mockDb.select).not.toHaveBeenCalled();
  });

  it("refuses a connected_account_id that is not a UUID", async () => {
    const res = await v1ListPosts(SCOPE, { connectedAccountId: "nope" });
    expect(res).toMatchObject({ ok: false });
    expect(mockDb.select).not.toHaveBeenCalled();
  });
});
