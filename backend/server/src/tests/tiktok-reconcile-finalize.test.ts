/**
 * A TikTok publish TikTok confirmed only after the 5 minute wait was finalized
 * as failed: the post.failed webhook and failure email went out then. When the
 * reconcile later finds it live, it must run the normal finalize again with
 * the webhook latch re-armed, or a webhook consumer only ever hears "failed"
 * for a video that is live (and may publish it again). The failure email latch
 * stays: that email already went out and is not re-sent.
 */

import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  selectRows: [] as unknown[],
  updates: [] as { set: Record<string, unknown>; where: unknown }[],
  updateReturns: [] as unknown[][],
  finalize: vi.fn(async () => undefined),
  releaseKey: vi.fn(async () => undefined),
}));

function selectChain() {
  const proxy: unknown = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "then") {
          return (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) =>
            Promise.resolve(h.selectRows).then(ok, ko);
        }
        return () => proxy;
      },
    },
  );
  return proxy;
}

vi.mock("../db/index.js", () => ({
  db: {
    select: vi.fn(() => selectChain()),
    update: vi.fn(() => ({
      set: (set: Record<string, unknown>) => ({
        where: (where: unknown) => {
          const entry = { set, where };
          h.updates.push(entry);
          const result = h.updateReturns.shift() ?? [];
          const done = Promise.resolve(result);
          return Object.assign(done, { returning: () => done });
        },
      }),
    })),
  },
}));
vi.mock("../lib/token-refresh.js", () => ({
  getValidToken: vi.fn(async () => "tok"),
}));
vi.mock("../publish/finalize-post.js", () => ({
  maybeFinalizePostPublish: h.finalize,
}));
vi.mock("../lib/post-metadata-claim.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/post-metadata-claim.js")>()),
  releasePostMetadataKey: h.releaseKey,
}));

import { reconcileTikTokUnconfirmed } from "../lib/tiktok-reconcile.js";
import {
  POST_FINALIZED_KEY,
  PUBLISH_WEBHOOK_SENT_KEY,
} from "../lib/post-metadata-claim.js";

const ROW = {
  id: "pub-1",
  postId: "post-1",
  userId: "user-1",
  stored: "ttpub:abc",
  accountId: "acct-1",
};

function stubStatus(status: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ data: { status, fail_reason: "spam" } })),
  );
}

function whereSql(where: unknown): string {
  return new PgDialect().sqlToQuery(where as SQL).sql;
}

beforeEach(() => {
  h.selectRows = [ROW];
  h.updates = [];
  h.updateReturns = [];
  h.finalize.mockClear();
  h.releaseKey.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("reconcileTikTokUnconfirmed", () => {
  it("finalizes the post again, with the webhook latch re-armed, when the video went live", async () => {
    stubStatus("PUBLISH_COMPLETE");
    h.updateReturns = [[{ id: "pub-1" }]];

    const res = await reconcileTikTokUnconfirmed();

    expect(res.published).toBe(1);
    expect(h.releaseKey).toHaveBeenCalledWith("post-1", PUBLISH_WEBHOOK_SENT_KEY);
    expect(h.releaseKey).toHaveBeenCalledWith("post-1", POST_FINALIZED_KEY);
    expect(h.releaseKey).not.toHaveBeenCalledWith("post-1", "_failureEmailSentAt");
    expect(h.finalize).toHaveBeenCalledWith("post-1", "user-1");
    expect(h.releaseKey.mock.invocationCallOrder[0]).toBeLessThan(
      h.finalize.mock.invocationCallOrder[0]!,
    );
  });

  it("does nothing more when another run (or a retry) already moved the row", async () => {
    stubStatus("PUBLISH_COMPLETE");
    h.updateReturns = [[]];

    const res = await reconcileTikTokUnconfirmed();

    expect(res.published).toBe(0);
    expect(h.releaseKey).not.toHaveBeenCalled();
    expect(h.finalize).not.toHaveBeenCalled();
  });

  it("records TikTok's rejection only on a row that is still failed", async () => {
    stubStatus("FAILED");

    await reconcileTikTokUnconfirmed();

    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]!.set.lastError).toMatch(/rejected/);
    expect(whereSql(h.updates[0]!.where)).toMatch(/"status" = \$\d/);
    expect(h.finalize).not.toHaveBeenCalled();
  });
});
