import { redis } from "./redis.js";

/**
 * Long enough to cover the platform call and the database writes that follow
 * it, short enough that a crashed run retries on the next cron tick rather
 * than being stranded.
 */
const DEFAULT_LEASE_SECONDS = 15 * 60;

/**
 * Take a short exclusive lease on one unit of cron work.
 *
 * The resurface and autoplug crons select their pending rows, act on the
 * platform, and only then mark the row terminal. Two overlapping runs — BullMQ
 * re-delivering a stalled job, or a second worker process during a deploy —
 * therefore both see the same row as pending and both post to the platform,
 * which the user sees as a duplicate retweet or a duplicate plug comment.
 *
 * A lease taken immediately before the platform call closes that window
 * without a new column and without a terminal "processing" state that a dead
 * worker could strand a row in: the key simply expires.
 *
 * Fails open. No Redis, or a Redis that will not answer, means proceeding as
 * before — a possible duplicate is a better outcome than a cron that silently
 * stops doing the work it exists for.
 */
export async function claimCronWork(
  key: string,
  leaseSeconds: number = DEFAULT_LEASE_SECONDS,
): Promise<boolean> {
  if (!redis) return true;
  try {
    const result = await redis.set(key, new Date().toISOString(), {
      nx: true,
      ex: leaseSeconds,
    });
    return result !== null;
  } catch (err) {
    console.warn(
      "[cron] could not check the work lease; proceeding without it",
      key,
      err,
    );
    return true;
  }
}

/**
 * Hand a lease back when the work it guarded certainly did not happen (the
 * platform refused the request outright), so the next run can try again
 * instead of waiting out the lease. Best effort: the lease expires anyway.
 */
export async function releaseCronWork(key: string): Promise<void> {
  if (!redis) return;
  try {
    await redis.del(key);
  } catch (err) {
    console.warn("[cron] could not release the work lease", key, err);
  }
}

/**
 * How long a lease is held once the platform accepted the work but the row
 * could not be marked done. The row still reads pending, and letting the
 * normal lease lapse re-ran it on a later tick: a second quote or reply.
 */
export const HELD_LEASE_SECONDS = 7 * 24 * 60 * 60;

/**
 * Extend a lease taken with `claimCronWork` so the work is not repeated while
 * its row cannot be closed. Best effort, like the claim itself.
 */
export async function holdCronWork(
  key: string,
  leaseSeconds: number = HELD_LEASE_SECONDS,
): Promise<void> {
  if (!redis) return;
  try {
    await redis.set(key, new Date().toISOString(), { ex: leaseSeconds });
  } catch (err) {
    console.error("[cron] could not hold the work lease; the work may repeat", key, err);
  }
}

export function resurfaceEventClaimKey(eventId: string): string {
  return `cron:claim:resurface:${eventId}`;
}

export function autoPlugClaimKey(autoPlugId: string): string {
  return `cron:claim:autoplug:${autoPlugId}`;
}
