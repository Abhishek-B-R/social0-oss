/**
 * `social0-publisher`: runs X / TikTok / Bluesky publishes from the durable
 * `server-publish` queue, in its own process so API restarts and crashes never
 * cut an upload off. Same publish engine as the API (`runPlatformJobOnServer`).
 *
 * A job is taken by one worker and never retried by BullMQ (attempts: 1); if
 * this process dies mid-job, BullMQ re-delivers it once as stalled, and the
 * publication lease makes that re-run a no-op when the first run already
 * claimed the delivery.
 */
import { initSentry } from "./instrument.js";

await initSentry();

const { loadEnv, QUEUES, getRedisUrl } = await import("@social0/shared");
const { Worker } = await import("bullmq");
const { runPlatformJobOnServer } = await import("./publish/process-platform-server.js");
const { PUBLISHER_ALIVE_KEY, PUBLISHER_ALIVE_TTL_SEC } = await import(
  "./publish/server-publish-queue.js"
);
const { SHUTDOWN_DEADLINE_MS } = await import("./lib/graceful-shutdown.js");
const { closeDb } = await import("./db/index.js");

loadEnv();

const worker = new Worker(
  QUEUES.SERVER_PUBLISH,
  async (job) => {
    await runPlatformJobOnServer(null, job.data);
  },
  {
    connection: { url: getRedisUrl(), maxRetriesPerRequest: null },
    concurrency: Math.max(1, Number(process.env.PUBLISHER_CONCURRENCY ?? 4)),
    lockDuration: 60_000,
    maxStalledCount: 1,
  },
);
worker.on("failed", (job, err) =>
  console.error("[publisher] job failed", job?.data?.platform, job?.data?.publicationId, err),
);
worker.on("error", (err) => console.error("[publisher] worker error", err));

// Tells the API a consumer is running; without it the API publishes in-process.
const client = await worker.client;
const beat = () =>
  client
    .set(PUBLISHER_ALIVE_KEY, String(process.pid), { EX: PUBLISHER_ALIVE_TTL_SEC })
    .catch((err: unknown) => console.error("[publisher] heartbeat failed", err));
await beat();
const heartbeat = setInterval(beat, 10_000);

console.log(`[publisher] consuming ${QUEUES.SERVER_PUBLISH}`);
process.send?.("ready");

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  console.log(`[publisher] ${signal}: finishing active publishes`);
  clearInterval(heartbeat);
  const hardStop = setTimeout(() => process.exit(1), SHUTDOWN_DEADLINE_MS);
  hardStop.unref();
  try {
    await worker.close(); // waits for jobs in progress; takes no new ones
    await closeDb();
  } finally {
    process.exit(0);
  }
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
