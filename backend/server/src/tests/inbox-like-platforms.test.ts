import { describe, expect, it } from "vitest";
import {
  inboxCommentLikeSupported,
  likeCommentOnPlatform,
} from "../lib/inbox/like-comment.js";

describe("inboxCommentLikeSupported", () => {
  it("covers every comments-inbox platform that exposes likes", () => {
    expect(inboxCommentLikeSupported("facebook")).toBe(true);
    expect(inboxCommentLikeSupported("twitter_x")).toBe(true);
    expect(inboxCommentLikeSupported("bluesky")).toBe(true);
    expect(inboxCommentLikeSupported("threads")).toBe(true);
    expect(inboxCommentLikeSupported("youtube")).toBe(true);
  });

  it("is off for Instagram (no comment like edge) and LinkedIn (needs actor URN)", async () => {
    expect(inboxCommentLikeSupported("instagram")).toBe(false);
    expect(inboxCommentLikeSupported("linkedin")).toBe(false);
    const res = await likeCommentOnPlatform({
      platform: "instagram",
      commentId: "1",
      accessToken: "t",
      platformUserId: "u",
    });
    expect(res.ok).toBe(false);
  });

  it("stays off for platforms without a comments inbox", () => {
    expect(inboxCommentLikeSupported("tiktok")).toBe(false);
    expect(inboxCommentLikeSupported("pinterest")).toBe(false);
  });
});
