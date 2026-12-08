import { useCallback, useState } from "react";
import { usePostHog } from "@posthog/react";
import { toast } from "sonner";
import { useInvalidateQueries } from "@/hooks/use-invalidate-queries";
import { capturePostAction } from "@/lib/posthog-events";
import { useDashboardBasePath } from "@/lib/dashboard-base-path";
import { postAgain } from "@/api/posts";
import { getPostPublicationList } from "@/api/publish";
import { sortBySlowPlatformsLast } from "@/lib/publish-order";
import { localId } from "@/features/dashboard/composer/media-intake";
import { addTrayJob, type TrayRow } from "@/features/dashboard/publish/publish-store";
import { trackPublish } from "@/features/dashboard/publish/track-publish";
import { beginPostAgain } from "./post-again-guard";

function trayTitle(title: string | null | undefined): string {
  const t = (title ?? "").trim();
  if (!t) return "Post again";
  return t.length > 60 ? `${t.slice(0, 57)}…` : t;
}

export type PostAgainDeps = {
  postAgain: typeof postAgain;
  getPostPublicationList: typeof getPostPublicationList;
  addTrayJob: typeof addTrayJob;
  trackPublish: typeof trackPublish;
  onError: (message: string) => void;
  onCloned: () => void;
  onDone: () => void;
  basePath: string;
};

/**
 * Clone `postId` and publish the clone now, reporting into the PublishTray.
 * Returns false when a Post again for this post is already running: the
 * second pick is ignored instead of publishing a second copy.
 */
export async function runPostAgain(
  postId: string,
  opts: { title?: string | null } | undefined,
  deps: PostAgainDeps,
): Promise<boolean> {
  const release = beginPostAgain(postId);
  if (!release) return false;
  let result: Awaited<ReturnType<typeof postAgain>>;
  try {
    try {
      result = await deps.postAgain(postId);
    } catch (e) {
      result = {
        success: false,
        error: e instanceof Error && e.message ? e.message : "Couldn't post again. Try again.",
      };
    }
    if (!result.success) {
      deps.onError(result.error);
      return true;
    }

    let rows: TrayRow[] = [];
    try {
      const list = await deps.getPostPublicationList(result.newPostId);
      rows = sortBySlowPlatformsLast(list).map((r) => ({
        accountId: r.connectedAccountId,
        platform: r.platform,
        handle: r.platformUsername ? `@${r.platformUsername}` : r.platform,
        status: "waiting",
        publicationId: r.publicationId,
      }));
    } catch {
      // The tray fills the rows in from its own polling.
    }

    const jobId = localId("job");
    deps.addTrayJob({
      id: jobId,
      title: trayTitle(opts?.title),
      kind: "now",
      phase: "publishing",
      uploadPercent: null,
      postId: result.newPostId,
      rows,
      createdAt: Date.now(),
      basePath: deps.basePath,
    });
    // The tray card is the feedback now; a later pick is a deliberate one.
    release();
    deps.onCloned();

    await deps.trackPublish({
      jobId,
      postId: result.newPostId,
      streamUrl: result.streamUrl ?? null,
    });
    deps.onDone();
    return true;
  } finally {
    release();
  }
}

/**
 * "Post again": clone a published post and publish it now. Progress goes to
 * the PublishTray (same as the composer), so nothing blocks the page and
 * menus can close right away. `loadingId` covers only the clone request.
 */
export function usePostAgain(source: string = "post_detail"): {
  run: (postId: string, opts?: { title?: string | null }) => Promise<void>;
  loadingId: string | null;
} {
  const invalidateQueries = useInvalidateQueries();
  const posthog = usePostHog();
  const basePath = useDashboardBasePath();
  const [loadingId, setLoadingId] = useState<string | null>(null);

  const run = useCallback(
    async (postId: string, opts?: { title?: string | null }) => {
      setLoadingId(postId);
      await runPostAgain(postId, opts, {
        postAgain,
        getPostPublicationList,
        addTrayJob,
        trackPublish,
        basePath,
        onError: (message) => {
          setLoadingId(null);
          toast.error(message);
        },
        onCloned: () => {
          setLoadingId(null);
          invalidateQueries();
        },
        onDone: () => {
          invalidateQueries();
          capturePostAction(posthog, "post_again_completed", { source });
        },
      });
      setLoadingId((cur) => (cur === postId ? null : cur));
    },
    [basePath, invalidateQueries, posthog, source],
  );

  return { run, loadingId };
}
