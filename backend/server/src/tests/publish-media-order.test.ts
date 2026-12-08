import { describe, expect, it, vi } from "vitest";

/**
 * getMediaWithUrls (Facebook, TikTok photos, YouTube) selected with `inArray` and
 * no ORDER BY, so a carousel could publish in whatever order Postgres returned.
 */
const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const rows = [
  { id: ID_B, url: "http://localhost:5173/b.jpg", mimeType: "image/jpeg", sizeBytes: 2 },
  { id: ID_A, url: "http://localhost:5173/a.jpg", mimeType: "image/jpeg", sizeBytes: 1 },
];

vi.mock("@/db", () => ({
  db: { select: () => ({ from: () => ({ where: async () => rows }) }) },
}));
vi.mock("@/db/schema", () => import("../db/schema.js"));
vi.mock("@/lib/publish-validation", () => import("../lib/publish-validation.js"));
vi.mock("@/lib/r2", () => ({
  getR2KeyFromUrl: vi.fn(),
  getR2ObjectByteRange: vi.fn(),
  getR2ObjectBytes: vi.fn(),
  getR2ObjectMetadata: vi.fn(),
  isR2Configured: () => false,
}));
vi.mock("@/lib/twitter-media-upload-fetch", () => ({ isPublishWorkerRuntime: () => false }));

import { getMediaWithUrls } from "../lib/publish-platforms/media.js";

describe("getMediaWithUrls", () => {
  it("returns media in the post's mediaIds order, not the database's", async () => {
    const media = await getMediaWithUrls([ID_A, ID_B]);
    expect(media.map((m) => m.url)).toEqual([
      "http://localhost:5173/a.jpg",
      "http://localhost:5173/b.jpg",
    ]);
    expect(media[0]).toEqual({ url: "http://localhost:5173/a.jpg", mimeType: "image/jpeg", sizeBytes: 1 });
  });
});
