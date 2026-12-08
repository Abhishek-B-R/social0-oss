import { describe, expect, it, vi } from "vitest";

vi.mock("@posthog/react", () => ({ usePostHog: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/hooks/use-invalidate-queries", () => ({ useInvalidateQueries: () => () => {} }));
vi.mock("@/lib/posthog-events", () => ({ capturePostAction: vi.fn() }));
vi.mock("@/lib/dashboard-base-path", () => ({ useDashboardBasePath: () => "/dashboard" }));
vi.mock("@/api/posts", () => ({ postAgain: vi.fn() }));
vi.mock("@/api/publish", () => ({ getPostPublicationList: vi.fn() }));
vi.mock("@/features/dashboard/publish/publish-store", () => ({ addTrayJob: vi.fn() }));
vi.mock("@/features/dashboard/publish/track-publish", () => ({ trackPublish: vi.fn() }));

import { runPostAgain, type PostAgainDeps } from "./use-post-again";

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function deps(postAgain: PostAgainDeps["postAgain"]): PostAgainDeps {
  return {
    postAgain,
    getPostPublicationList: vi.fn(async () => []),
    addTrayJob: vi.fn(),
    trackPublish: vi.fn(async () => {}),
    onError: vi.fn(),
    onCloned: vi.fn(),
    onDone: vi.fn(),
    basePath: "/dashboard",
  };
}

describe("runPostAgain", () => {
  /**
   * The menu closes at once and nothing shows until the clone returns, so a
   * second pick on a slow network cloned and published the post twice.
   */
  it("ignores a second pick while the first clone is in flight", async () => {
    const clone = deferred<{ success: true; newPostId: string; streamUrl?: string }>();
    const postAgain = vi.fn(() => clone.promise) as unknown as PostAgainDeps["postAgain"];
    const d = deps(postAgain);

    const first = runPostAgain("p1", undefined, d);
    const second = runPostAgain("p1", undefined, d);
    clone.resolve({ success: true, newPostId: "n1" });
    await Promise.all([first, second]);

    expect(postAgain).toHaveBeenCalledTimes(1);
    expect(d.addTrayJob).toHaveBeenCalledTimes(1);
  });

  it("allows another Post again once the first has its tray card", async () => {
    const postAgain = vi.fn(async () => ({ success: true as const, newPostId: "n" }));
    const d = deps(postAgain as unknown as PostAgainDeps["postAgain"]);
    await runPostAgain("p2", undefined, d);
    await runPostAgain("p2", undefined, d);
    expect(postAgain).toHaveBeenCalledTimes(2);
  });

  it("frees the post after a failed clone", async () => {
    const postAgain = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ success: true, newPostId: "n" });
    const d = deps(postAgain as unknown as PostAgainDeps["postAgain"]);
    await runPostAgain("p3", undefined, d);
    expect(d.onError).toHaveBeenCalledWith("offline");
    await runPostAgain("p3", undefined, d);
    expect(postAgain).toHaveBeenCalledTimes(2);
  });
});
