import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchPlatformPublicationMetrics } from "../lib/analytics/fetch-platform-metrics.js";
import {
  fromCachedRead,
  toCachedRead,
} from "../lib/analytics/negative-cache.js";
import { shouldCachePlatformRead } from "../lib/platform-api-cache.js";
import { isPlatformAuthError } from "../lib/platform-auth-errors.js";

function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const base = {
  platformPostId: "123_456",
  platformUserId: "123",
  accessToken: "tok",
};

afterEach(() => vi.unstubAllGlobals());

describe("isPlatformAuthError on response bodies", () => {
  it("recognizes Meta code 190 and TikTok access_token_invalid bodies", () => {
    expect(isPlatformAuthError({ error: { code: 190, message: "x" } })).toBe(true);
    expect(isPlatformAuthError({ error: { code: "access_token_invalid" } })).toBe(true);
    expect(isPlatformAuthError({ error: { code: 100, message: "bad" } })).toBe(false);
  });
});

describe("expired tokens map to the reconnect result", () => {
  const expired = {
    status: "scope_missing",
    missingScopes: ["token_expired"],
  };

  it("Facebook code 190", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        reply(400, { error: { code: 190, message: "Error validating access token" } }),
      ),
    );
    const r = await fetchPlatformPublicationMetrics({ ...base, platform: "facebook" });
    expect(r).toMatchObject(expired);
  });

  it("Instagram, Threads, Pinterest, LinkedIn, TikTok", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(401, { message: "Unauthorized", error: { code: 190 } })),
    );
    for (const platform of ["instagram", "threads", "pinterest", "linkedin"]) {
      const r = await fetchPlatformPublicationMetrics({ ...base, platform });
      expect(r, platform).toMatchObject(expired);
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        reply(401, { error: { code: "access_token_invalid", message: "bad" } }),
      ),
    );
    const t = await fetchPlatformPublicationMetrics({
      ...base,
      platform: "tiktok",
      platformPostId: "7234567890123456789",
    });
    expect(t).toMatchObject(expired);
  });

  it("LinkedIn 403 stays unsupported", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply(403, { message: "Not enough permissions" })),
    );
    const r = await fetchPlatformPublicationMetrics({ ...base, platform: "linkedin" });
    expect(r.status).toBe("unsupported");
  });
});

describe("Facebook multi-metric insights", () => {
  it("retries per metric when one name is invalid and flags the result", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (!u.includes("/insights")) {
        return reply(200, {
          shares: { count: 2 },
          likes: { summary: { total_count: 5 } },
          comments: { summary: { total_count: 1 } },
        });
      }
      const metric = new URL(u).searchParams.get("metric");
      if (metric === "post_media_view") {
        return reply(200, { data: [{ name: "post_media_view", values: [{ value: 90 }] }] });
      }
      return reply(400, {
        error: { code: 100, message: "(#100) metric[0] must be a valid insights metric" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const r = await fetchPlatformPublicationMetrics({ ...base, platform: "facebook" });
    expect(r.status).toBe("ok");
    expect(r.metrics.views).toBe(90);
    expect(r.metrics.clicks).toBeUndefined();
    expect(r.error).toMatch(/post_clicks/);
    // fields + combined + 2 single retries; no page_story_id lookup (id has "_")
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe("negative cache envelope", () => {
  it("lets errors and dead tokens through the cache guard, keeps real scope gaps out", () => {
    const err = { status: "error" as const, metrics: {}, error: "gone" };
    const dead = {
      status: "scope_missing" as const,
      metrics: {},
      missingScopes: ["token_expired"],
    };
    const scope = {
      status: "scope_missing" as const,
      metrics: {},
      missingScopes: ["read_insights"],
    };
    expect(shouldCachePlatformRead(err)).toBe(false);
    expect(shouldCachePlatformRead(toCachedRead(err))).toBe(true);
    expect(fromCachedRead(toCachedRead(err))).toEqual(err);
    expect(shouldCachePlatformRead(toCachedRead(dead))).toBe(true);
    expect(fromCachedRead(toCachedRead(dead))).toEqual(dead);
    expect(shouldCachePlatformRead(toCachedRead(scope))).toBe(false);
  });
});

describe("post analytics id validation", () => {
  it("rejects a non-uuid post id with 400 before touching the DB", async () => {
    const { postAnalyticsForScope } = await import("../services/analytics.js");
    await expect(
      postAnalyticsForScope({ resourceUserId: "u", workspaceId: null }, "not-a-uuid"),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});
