import { describe, expect, it } from "vitest";
import type { EnrichedJobSnapshot } from "../lib/resolve-job-snapshot.js";
import { formatV1JobResponse } from "../lib/v1-job-format.js";

describe("formatV1JobResponse", () => {
  it("keeps one status per account when two accounts share a platform", () => {
    const snapshot = {
      trackingId: "t1",
      postId: "p1",
      status: "completed",
      total: 2,
      completed: 1,
      failed: 1,
      updatedAt: 2,
      events: [
        { phase: "platform_failed", platform: "twitter_x", connectedAccountId: "acc-a", message: "boom", ts: 1 },
        { phase: "platform_success", platform: "twitter_x", connectedAccountId: "acc-b", message: "ok", ts: 2 },
      ],
    } as unknown as EnrichedJobSnapshot;

    const res = formatV1JobResponse(snapshot);

    expect(res.status).toBe("partial");
    expect(res.platform_statuses).toHaveLength(2);
    expect(res.errors).toEqual([{ platform: "twitter_x", connected_account_id: "acc-a", message: "boom" }]);
  });
});
