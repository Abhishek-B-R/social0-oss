/**
 * A 2xx from POST /2/tweets means the tweet is live. Throwing when the body
 * could not be read (or carried no id) sent the lone-tweet path into the
 * failure branch: the row was written `failed`, and a Retry posted it again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTwitterTweetFetch } from "../lib/twitter-tweet-fetch.js";

beforeEach(() => {
  process.env.TWITTER_CONSUMER_KEY = "test-key";
  process.env.TWITTER_CONSUMER_SECRET = "test-secret";
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createTwitterTweetFetch", () => {
  it("returns the id on a normal 201", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: { id: "t1", text: "hi" } }, { status: 201 })));
    await expect(createTwitterTweetFetch({ text: "hi" }, "a", "s")).resolves.toEqual({
      data: { id: "t1", text: "hi" },
    });
  });

  it.each([
    ["an unreadable body", () => new Response("not json", { status: 201 })],
    ["no data", () => Response.json({}, { status: 201 })],
    ["data without an id", () => Response.json({ data: {} }, { status: 201 })],
  ])("does not throw on a 2xx with %s (the tweet is live)", async (_label, make) => {
    vi.stubGlobal("fetch", vi.fn(async () => make()));
    const res = await createTwitterTweetFetch({ text: "hi" }, "a", "s");
    expect(res.data.id).toBeUndefined();
  });

  it("still throws on an error status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ detail: "duplicate" }, { status: 403 })),
    );
    await expect(createTwitterTweetFetch({ text: "hi" }, "a", "s")).rejects.toThrow();
  });
});
