import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { PublishPlatformJob } from "@social0/shared";
import {
  PUBLISHER_ALIVE_KEY,
  enqueueToPublisher,
  resetPublisherAliveCache,
} from "../publish/server-publish-queue.js";

const JOB = {
  postId: "p1",
  userId: "u1",
  publicationId: "pub1",
  connectedAccountId: "a1",
  platform: "twitter_x",
} as PublishPlatformJob;

function appWith(alive: string | null, add = vi.fn(async () => ({}))) {
  const get = vi.fn(async () => alive);
  return {
    app: { queues: { serverPublish: { client: Promise.resolve({ get }), add } } } as unknown as FastifyInstance,
    add,
    get,
  };
}

beforeEach(() => resetPublisherAliveCache());

describe("enqueueToPublisher", () => {
  it("queues the job when the publisher process is alive", async () => {
    const { app, add, get } = appWith("123");
    expect(await enqueueToPublisher(app, JOB)).toBe(true);
    expect(get).toHaveBeenCalledWith(PUBLISHER_ALIVE_KEY);
    expect(add).toHaveBeenCalledWith("twitter_x", JOB);
  });

  it("runs in-process when no publisher heartbeat exists", async () => {
    const { app, add } = appWith(null);
    expect(await enqueueToPublisher(app, JOB)).toBe(false);
    expect(add).not.toHaveBeenCalled();
  });

  it("runs in-process when Redis fails instead of losing the publish", async () => {
    const { app } = appWith("123", vi.fn(async () => {
      throw new Error("redis down");
    }));
    expect(await enqueueToPublisher(app, JOB)).toBe(false);
  });

  it("runs in-process without an app (cron / tests)", async () => {
    expect(await enqueueToPublisher(null, JOB)).toBe(false);
  });
});
