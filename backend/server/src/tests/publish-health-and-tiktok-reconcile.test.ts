import { describe, expect, it, vi } from "vitest";

vi.mock("../db/index.js", () => ({ db: {} }));

import { assessPublishHealth } from "../lib/publish-health.js";
import { decideTikTokReconcile } from "../lib/tiktok-reconcile.js";

const ok = { platform: "x", status: "published", lastError: null };
const bad = (platform: string, err: string) => ({ platform, status: "failed", lastError: err });

describe("assessPublishHealth", () => {
  it("stays quiet on a normal hour", () => {
    const h = assessPublishHealth([ok, ok, ok, bad("x", "boom")], 0, 60);
    expect(h.alert).toBe(false);
    expect(h.failed).toBe(1);
  });

  it("alerts on a failure spike and groups errors with ids stripped", () => {
    const rows = [
      ...Array.from({ length: 6 }, (_, i) => bad("twitter_x", `Payment Required ${i}`)),
      ok,
    ];
    const h = assessPublishHealth(rows, 0, 60);
    expect(h.alert).toBe(true);
    expect(h.topErrors[0]).toEqual({ platform: "twitter_x", error: "Payment Required #", count: 6 });
  });

  it("alerts when publishes are stuck even without failures", () => {
    expect(assessPublishHealth([ok], 3, 60).alert).toBe(true);
  });
});

describe("decideTikTokReconcile", () => {
  it("flips confirmed publishes to published", () => {
    expect(decideTikTokReconcile({ status: "PUBLISH_COMPLETE" })).toBe("published");
    expect(decideTikTokReconcile({ status: "SEND_TO_USER_INBOX" })).toBe("published");
  });
  it("records TikTok's rejection", () => {
    expect(decideTikTokReconcile({ status: "FAILED" })).toBe("failed");
  });
  it("keeps waiting while TikTok is still processing", () => {
    expect(decideTikTokReconcile({ status: "PROCESSING_DOWNLOAD" })).toBe("wait");
    expect(decideTikTokReconcile({})).toBe("wait");
  });
});
