import type { FastifyInstance } from "fastify";
import type { PublishPlatformJob } from "@social0/shared";

/**
 * X / TikTok / Bluesky publishes used to run inside the API process, so an API
 * crash or a deploy that outlasted the drain lost them mid-upload. They now go
 * to a durable Redis queue that the separate `social0-publisher` process
 * (src/publisher.ts) works through; a job waits in Redis while that process
 * restarts.
 *
 * The publisher refreshes this key every few seconds. When it is missing (the
 * process isn't deployed or is down), the API runs the job itself as before,
 * so a publish never waits on a consumer that doesn't exist.
 */
export const PUBLISHER_ALIVE_KEY = "social0:publisher:alive";
export const PUBLISHER_ALIVE_TTL_SEC = 30;

const ALIVE_CHECK_TTL_MS = 5_000;
let aliveCache: { at: number; alive: boolean } | null = null;

async function publisherAlive(app: FastifyInstance): Promise<boolean> {
  if (aliveCache && Date.now() - aliveCache.at < ALIVE_CHECK_TTL_MS) return aliveCache.alive;
  const client = await app.queues.serverPublish.client;
  const alive = (await client.get(PUBLISHER_ALIVE_KEY)) !== null;
  aliveCache = { at: Date.now(), alive };
  return alive;
}

/** Hand the job to the publisher process. False = run it here instead. */
export async function enqueueToPublisher(
  app: FastifyInstance | null,
  job: PublishPlatformJob,
): Promise<boolean> {
  const queue = app?.queues?.serverPublish;
  if (!app || !queue) return false;
  try {
    if (!(await publisherAlive(app))) return false;
    await queue.add(job.platform, job);
    return true;
  } catch (err) {
    console.error("[server-publish] enqueue failed, publishing in-process", job.platform, err);
    return false;
  }
}

/** Tests only. */
export function resetPublisherAliveCache(): void {
  aliveCache = null;
}
