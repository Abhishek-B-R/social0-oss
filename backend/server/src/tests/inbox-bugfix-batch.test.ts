/**
 * Inbox bug batch: incomplete pages never cache as whole, DM reconnect
 * detection, top-level reply targets, DM text-after-media, reply dedupe.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchPublicationComments,
  type CommentFetchInput,
} from "../lib/inbox/fetch-comments.js";
import { isMessagingPermissionError } from "../lib/inbox/fetch-dms.js";
import { shouldCachePlatformRead } from "../lib/platform-api-cache.js";
import { PlatformRateLimitError } from "../lib/platform-rate-limit.js";
import { topLevelReplyTarget } from "../lib/inbox/thread-root.js";
import { replyToDmOnPlatform } from "../lib/inbox/reply-dm.js";
import {
  rememberSent,
  replyDedupeKey,
  resetReplyDedupe,
  wasJustSent,
} from "../lib/inbox/reply-dedupe.js";
import type { InboxComment } from "../lib/inbox/types.js";

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function commentInput(platform: string): CommentFetchInput {
  return {
    platform,
    platformPostId: "1789",
    platformPostUrl: null,
    platformUserId: "me",
    accessToken: "token",
    accountId: "acc",
    accountLabel: "creator",
    postId: "post",
    publicationId: "pub",
    postSnippet: "hi",
    postContent: "hi",
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Graph comment paging", () => {
  const page1 = {
    data: [{ id: "c1", message: "a", created_time: "2026-12-01T00:00:00Z" }],
    paging: { next: "https://graph.facebook.com/page2" },
  };

  it("a failed later page is status error (never cached as complete) but keeps earlier comments", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("page2") ? json(500, { error: { message: "boom", code: 1 } }) : json(200, page1),
      ),
    );
    const result = await fetchPublicationComments(commentInput("facebook"));
    expect(result.status).toBe("error");
    expect(result.comments.map((c) => c.id)).toEqual(["c1"]);
    expect(shouldCachePlatformRead(result)).toBe(false);
  });

  it("a throttled later page throws so the read cools down", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("page2") ? json(400, { error: { message: "limit", code: 17 } }) : json(200, page1),
      ),
    );
    await expect(fetchPublicationComments(commentInput("facebook"))).rejects.toBeInstanceOf(
      PlatformRateLimitError,
    );
  });

  it("hitting the page cap with more pages left is ok + a 'most recent only' notice", async () => {
    const endless = {
      data: [{ id: "c1", message: "a", created_time: "2026-12-01T00:00:00Z" }],
      paging: { next: "https://graph.facebook.com/more" },
    };
    vi.stubGlobal("fetch", vi.fn(async () => json(200, endless)));
    const result = await fetchPublicationComments({ ...commentInput("facebook"), maxGraphPages: 2 });
    expect(result.status).toBe("ok");
    expect(result.error).toMatch(/most recent comments only/i);
  });

  it("a complete read carries no notice", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(200, { data: [] })));
    const result = await fetchPublicationComments(commentInput("facebook"));
    expect(result).toEqual({ comments: [], status: "ok" });
  });

  it("Instagram no longer requests user_likes", async () => {
    const fetchMock = vi.fn(async () => json(200, { data: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await fetchPublicationComments(commentInput("instagram"));
    const url = String((fetchMock.mock.calls[0] as unknown[])[0]);
    expect(url).not.toContain("user_likes");
  });
});

describe("YouTube reply paging", () => {
  it("a throttled replies fetch throws instead of caching a thread without replies", async () => {
    const thread = {
      items: [
        {
          snippet: {
            totalReplyCount: 3,
            topLevelComment: {
              id: "top",
              snippet: { textDisplay: "hi", authorDisplayName: "A", publishedAt: "2026-12-01T00:00:00Z" },
            },
          },
          replies: { comments: [] },
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("/comments?") ? json(429, {}) : json(200, thread),
      ),
    );
    await expect(fetchPublicationComments(commentInput("youtube"))).rejects.toBeInstanceOf(
      PlatformRateLimitError,
    );
  });
});

describe("isMessagingPermissionError", () => {
  it("matches Graph permission codes only", () => {
    expect(isMessagingPermissionError({ error: { code: 10, message: "x" } })).toBe(true);
    expect(isMessagingPermissionError({ error: { code: 200, message: "x" } })).toBe(true);
    expect(isMessagingPermissionError({ error: { code: 3, message: "needs manage_messages" } })).toBe(true);
  });

  it("does not flag #100 or generic messaging text", () => {
    expect(isMessagingPermissionError({ error: { code: 100, message: "(#100) bad param for messaging" } })).toBe(false);
    expect(isMessagingPermissionError({ error: { code: 2, message: "messaging service unavailable" } })).toBe(false);
  });
});

function c(partial: Partial<InboxComment> & { id: string }): InboxComment {
  return {
    platform: "youtube",
    accountId: "a",
    accountLabel: null,
    postId: "p",
    publicationId: "pub",
    platformPostId: "v",
    platformPostUrl: null,
    postSnippet: "",
    postContent: "",
    authorName: "X",
    authorHandle: null,
    text: "",
    createdAt: null,
    parentId: null,
    canReply: true,
    ...partial,
  };
}

describe("topLevelReplyTarget", () => {
  const thread = [
    c({ id: "top", authorHandle: "alice" }),
    c({ id: "r1", parentId: "top", authorHandle: "bob" }),
    c({ id: "r2", parentId: "r1", authorHandle: "carol" }),
  ];

  it("YouTube: a reply to a nested reply goes to the root with an @mention", () => {
    expect(topLevelReplyTarget("youtube", thread, "r2", "thanks")).toEqual({
      commentId: "top",
      text: "@carol thanks",
    });
  });

  it("YouTube: keeps an existing leading mention", () => {
    expect(topLevelReplyTarget("youtube", thread, "r1", "@bob thanks").text).toBe("@bob thanks");
  });

  it("Instagram: resolves the root but adds no mention", () => {
    expect(topLevelReplyTarget("instagram", thread, "r1", "thanks")).toEqual({
      commentId: "top",
      text: "thanks",
    });
  });

  it("top-level comments and other platforms are untouched", () => {
    expect(topLevelReplyTarget("youtube", thread, "top", "hi")).toEqual({ commentId: "top", text: "hi" });
    expect(topLevelReplyTarget("facebook", thread, "r2", "hi")).toEqual({ commentId: "r2", text: "hi" });
  });
});

describe("DM text after media", () => {
  it("attachment delivered + text failed is ok with a warning (retry cannot duplicate the image)", async () => {
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        call += 1;
        return call === 1
          ? json(200, { message_id: "m1" })
          : json(400, { error: { message: "text rejected" } });
      }),
    );
    const res = await replyToDmOnPlatform({
      platform: "instagram",
      conversationId: "conv",
      peerId: "peer",
      text: "hello",
      mediaUrl: "https://cdn.example.com/a.png",
      mediaMimeType: "image/png",
      accessToken: "t",
      platformUserId: "me",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.messageId).toBe("m1");
      expect(res.warning).toMatch(/text did not send/i);
    }
    expect(call).toBe(2);
  });
});

describe("reply dedupe", () => {
  beforeEach(() => resetReplyDedupe());

  it("blocks the same reply for a minute, only after a success was recorded", () => {
    const key = replyDedupeKey(["comment", "acc", "c1", "hi", undefined]);
    expect(wasJustSent(key)).toBe(false);
    rememberSent(key, 1_000);
    expect(wasJustSent(key, 30_000)).toBe(true);
    expect(wasJustSent(key, 62_000)).toBe(false);
  });

  it("different text or target is a different reply", () => {
    rememberSent(replyDedupeKey(["comment", "acc", "c1", "hi"]));
    expect(wasJustSent(replyDedupeKey(["comment", "acc", "c1", "hi again"]))).toBe(false);
    expect(wasJustSent(replyDedupeKey(["comment", "acc", "c2", "hi"]))).toBe(false);
  });
});
