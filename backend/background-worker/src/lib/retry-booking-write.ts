const BOOKING_RETRY_DELAYS_MS = [200, 1_000] as const;

/**
 * Run a database write that books work the platform already accepted, a few
 * times: a one-off connection blip must not leave the row pending.
 */
export async function retryBookingWrite<T>(
  write: () => Promise<T>,
  delaysMs: readonly number[] = BOOKING_RETRY_DELAYS_MS,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await write();
    } catch (err) {
      const delay = delaysMs[attempt];
      if (delay === undefined) throw err;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

