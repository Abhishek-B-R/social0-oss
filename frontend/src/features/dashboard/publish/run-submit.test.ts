import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";

const mocks = vi.hoisted(() => ({
  createPost: vi.fn(),
  createResurfaceSchedule: vi.fn(),
  createAutoPlug: vi.fn(),
  trackPublish: vi.fn(),
}));

vi.mock("@/api/posts", () => ({
  createPost: mocks.createPost,
  updateAndPublish: vi.fn(),
  updateDraft: vi.fn(),
  updatePost: vi.fn(),
}));
vi.mock("@/api/resurface", () => ({
  createResurfaceSchedule: mocks.createResurfaceSchedule,
  createAutoPlug: mocks.createAutoPlug,
}));
vi.mock("./track-publish", () => ({ trackPublish: mocks.trackPublish }));
vi.mock("@/lib/posthog-events", () => ({ capturePostLifecycle: vi.fn() }));

import { emptyDraft } from "@/features/dashboard/composer/payload";
import type { ComposerAccount } from "@/features/dashboard/composer/types";
import { runSubmit } from "./run-submit";
import * as store from "./publish-store";

const x: ComposerAccount = {
  id: "x1",
  platform: "twitter_x",
  platformUsername: "me",
  profileImageUrl: null,
  isActive: true,
  isTwitterPremium: false,
  tokenExpired: false,
};

describe("runSubmit auto-repost", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createPost.mockResolvedValue({ success: true, postId: "p1", queued: false });
    mocks.trackPublish.mockResolvedValue([{ accountId: "x1", status: "published" }]);
  });

  it("surfaces a failed auto-repost setup as a tray note", async () => {
    mocks.createResurfaceSchedule.mockResolvedValue({ success: false, error: "Upgrade to repost" });
    const draft = emptyDraft();
    draft.parts[0]!.text = "hello";
    draft.autoRepost = { intervalHours: 24, maxResurfaces: 3, plugComment: "" } as never;
    const spy = vi.spyOn(store, "updateTrayJob");

    await runSubmit({
      action: "now",
      mode: { kind: "new" } as never,
      draft,
      type: "text",
      accounts: [x],
      scheduledAt: null,
      queueSlotId: null,
      basePath: "/dashboard",
      queryClient: { invalidateQueries: vi.fn() } as unknown as QueryClient,
      posthog: null,
      reopen: () => {},
    });

    expect(mocks.createResurfaceSchedule).toHaveBeenCalled();
    const patches = spy.mock.calls
      .map((c) => c[1])
      .filter((p): p is (j: { notes?: string[] }) => { notes?: string[] } => typeof p === "function")
      .map((fn) => fn({ notes: [] }));
    expect(patches.flatMap((p) => p.notes ?? [])).toContain("Auto-repost: Upgrade to repost");
  });
});

/**
 * A dropped connection or a 5xx can arrive after the server created (and
 * enqueued) the post. Reporting it as a plain failure next to "Back to
 * composer" invited a resubmit that published the post twice.
 */
describe("runSubmit when the save's outcome is unknown", () => {
  const submit = (action: "now" | "schedule" | "draft") => {
    const draft = emptyDraft();
    draft.parts[0]!.text = "hello";
    return runSubmit({
      action,
      mode: { kind: "new" } as never,
      draft,
      type: "text",
      accounts: [x],
      scheduledAt: action === "schedule" ? new Date(Date.now() + 3_600_000) : null,
      queueSlotId: null,
      basePath: "/dashboard",
      queryClient: { invalidateQueries: vi.fn() } as unknown as QueryClient,
      posthog: null,
      reopen: () => {},
    });
  };
  const failedError = (spy: ReturnType<typeof vi.spyOn>) =>
    spy.mock.calls
      .map((c) => c[1] as { phase?: string; error?: string })
      .find((p) => p && typeof p === "object" && p.phase === "failed")?.error;

  beforeEach(() => vi.clearAllMocks());

  it.each(["now", "schedule"] as const)(
    "warns that a %s post may already exist after a network error",
    async (action) => {
      mocks.createPost.mockRejectedValue(new TypeError("Failed to fetch"));
      const spy = vi.spyOn(store, "updateTrayJob");
      await submit(action);
      expect(failedError(spy)).toMatch(/couldn.t confirm/i);
    },
  );

  it("warns after a 5xx", async () => {
    const { RpcHttpError } = await import("@/lib/rpc");
    mocks.createPost.mockRejectedValue(new RpcHttpError("Bad gateway", 502));
    const spy = vi.spyOn(store, "updateTrayJob");
    await submit("now");
    expect(failedError(spy)).toMatch(/couldn.t confirm/i);
  });

  it("keeps a definite refusal as is", async () => {
    const { RpcHttpError } = await import("@/lib/rpc");
    mocks.createPost.mockRejectedValue(new RpcHttpError("Free posts used up", 403));
    const spy = vi.spyOn(store, "updateTrayJob");
    await submit("now");
    expect(failedError(spy)).toBe("Free posts used up");
  });
});
