import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Instagram Stories: one image or video per story, posted as
 * media_type=STORIES. Stories take no caption, collaborators or comments,
 * so none of those are sent.
 */

const h = vi.hoisted(() => ({
  media: [] as { id: string; url: string; mimeType: string }[],
}));

vi.mock("@/lib/publish-log", () => ({
  publishLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/publish-validation", () => import("../lib/publish-validation.js"));
vi.mock("@/lib/platform-view-url", () => ({
  resolveInstagramProfileUrl: () => "https://www.instagram.com/brand/",
}));
vi.mock("../lib/publish-platforms/media.js", () => ({
  getOrderedMediaWithUrls: vi.fn(async () => h.media),
}));
vi.mock("../lib/publish-platforms/helpers.js", () => ({ sleep: vi.fn(async () => {}) }));

const { publishToInstagram, isInstagramStory } = await import(
  "../lib/publish-platforms/instagram.js"
);

type Call = { url: string; body: Record<string, unknown> | null };
let calls: Call[] = [];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      calls.push({ url, body });
      if (url.endsWith("/media")) return json({ id: "container-1" });
      if (url.includes("container-1?fields=status_code")) return json({ status_code: "FINISHED" });
      if (url.endsWith("/media_publish")) return json({ id: "story-9" });
      if (url.includes("story-9?fields=permalink")) return json({});
      return json({}, 404);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const pub = {
  publicationId: "pub",
  connectedAccountId: "acc",
  platform: "instagram",
  platformUserId: "ig-user",
  platformUsername: "brand",
} as never;
const post = (mediaIds: string[]) =>
  ({ id: "post", finalContent: "caption #tags", mediaIds, metadata: null }) as never;

describe("isInstagramStory", () => {
  it("reads the per-account story flag only when it is exactly true", () => {
    expect(isInstagramStory({ isStory: true })).toBe(true);
    expect(isInstagramStory({ isStory: "true" })).toBe(false);
    expect(isInstagramStory(undefined)).toBe(false);
  });
});

describe("publishToInstagram as a story", () => {
  it("posts one image as STORIES with no caption, collaborators or first comment", async () => {
    h.media = [{ id: "m1", url: "https://cdn.example/a.jpg", mimeType: "image/jpeg" }];
    const res = await publishToInstagram(pub, post(["m1"]), "tok", {
      isTrialReel: false,
      isStory: true,
      collaborators: ["friend"],
      firstComment: "#more",
    });
    expect(res.status).toBe("published");
    expect(res.platformPostId).toBe("story-9");
    const create = calls.find((c) => c.url.endsWith("/media"));
    expect(create?.body).toEqual({ media_type: "STORIES", image_url: "https://cdn.example/a.jpg" });
    expect(calls.some((c) => c.url.includes("/comments"))).toBe(false);
  });

  it("posts a video story and waits for processing before publishing", async () => {
    h.media = [{ id: "v1", url: "https://cdn.example/a.mp4", mimeType: "video/mp4" }];
    const res = await publishToInstagram(pub, post(["v1"]), "tok", { isTrialReel: true, isStory: true });
    expect(res.status).toBe("published");
    const create = calls.find((c) => c.url.endsWith("/media"));
    expect(create?.body).toEqual({ media_type: "STORIES", video_url: "https://cdn.example/a.mp4" });
    const order = calls.map((c) => c.url);
    const polled = order.findIndex((u) => u.includes("status_code"));
    const published = order.findIndex((u) => u.endsWith("/media_publish"));
    expect(polled).toBeGreaterThan(-1);
    expect(polled).toBeLessThan(published);
  });

  it("fails before calling Instagram when a story has more than one item", async () => {
    h.media = [
      { id: "m1", url: "https://cdn.example/a.jpg", mimeType: "image/jpeg" },
      { id: "m2", url: "https://cdn.example/b.jpg", mimeType: "image/jpeg" },
    ];
    const res = await publishToInstagram(pub, post(["m1", "m2"]), "tok", { isTrialReel: false, isStory: true });
    expect(res.status).toBe("failed");
    expect(res.lastError).toMatch(/one image or video/i);
    expect(calls).toHaveLength(0);
  });

  it("leaves feed posts unchanged when the flag is off", async () => {
    h.media = [{ id: "m1", url: "https://cdn.example/a.jpg", mimeType: "image/jpeg" }];
    await publishToInstagram(pub, post(["m1"]), "tok", { isTrialReel: false });
    const create = calls.find((c) => c.url.endsWith("/media"));
    expect(create?.body?.media_type).not.toBe("STORIES");
    expect(create?.body?.caption).toBe("caption #tags");
  });
});
