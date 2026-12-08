import { addDays } from "date-fns";
import { fromZonedTime, getTimezoneOffset } from "date-fns-tz";

export type QueueSlot = {
  id: string;
  userId: string;
  daysOfWeek: number[];
  hour: number;
  minute: number;
  isActive: boolean;
};

/**
 * Get the next occurrence of (dayOfWeek, hour, minute) in the given timezone
 * on or after fromDate, as a UTC Date.
 * dayOfWeek: 0=Sun, 1=Mon ... 6=Sat
 *
 * Wall-clock math runs on UTC getters and converts back through a zone-less
 * string, so the server's own zone (and its DST gaps) never applies.
 */
function slotToNextUTCDateSingle(
  dayOfWeek: number,
  hour: number,
  minute: number,
  timezone: string,
  fromDate: Date,
): Date {
  const fromWall = new Date(fromDate.getTime() + getTimezoneOffset(timezone, fromDate));
  const fromDay = fromWall.getUTCDay();
  const fromTime = fromWall.getUTCHours() * 60 + fromWall.getUTCMinutes();
  const slotTimeMinutes = hour * 60 + minute;

  let daysAhead = dayOfWeek - fromDay;
  if (daysAhead < 0) daysAhead += 7;
  if (daysAhead === 0 && slotTimeMinutes <= fromTime) daysAhead += 7;

  const candidate = new Date(
    Date.UTC(
      fromWall.getUTCFullYear(),
      fromWall.getUTCMonth(),
      fromWall.getUTCDate() + daysAhead,
      hour,
      minute,
      0,
      0,
    ),
  );
  return fromZonedTime(candidate.toISOString().slice(0, 23), timezone);
}

/**
 * Get the next occurrence of this slot (any of its daysOfWeek) at hour:minute
 * in the given timezone on or after fromDate, as a UTC Date.
 * daysOfWeek: array of 0-6 (0=Sun ... 6=Sat), e.g. [1,2,3,4,5] for Mon–Fri
 */
export function slotToNextUTCDate(
  daysOfWeek: number[],
  hour: number,
  minute: number,
  timezone: string,
  fromDate: Date,
): Date {
  if (daysOfWeek.length === 0) {
    return addDays(fromDate, 365);
  }
  let next: Date | null = null;
  for (const day of daysOfWeek) {
    const candidate = slotToNextUTCDateSingle(day, hour, minute, timezone, fromDate);
    if (!next || candidate.getTime() < next.getTime()) next = candidate;
  }
  return next!;
}

/**
 * Find the next available slot time (UTC) that is not in occupiedSlots.
 * Slots are considered in chronological order of next occurrence; returns the first that is not taken.
 * Returns both the UTC time and the slot id so the caller can record the queue assignment.
 */
export function getNextAvailableSlot(
  slots: QueueSlot[],
  occupiedSlots: Date[],
  userTimezone: string,
  fromDate: Date = new Date(),
): { utc: Date; slotId: string } | null {
  const activeSlots = slots.filter((s) => s.isActive && (s.daysOfWeek?.length ?? 0) > 0);
  if (activeSlots.length === 0) return null;

  const normalizeUtc = (d: Date) => Math.floor(d.getTime() / 60_000) * 60_000;
  const occupiedSet = new Set(occupiedSlots.map(normalizeUtc));

  type Candidate = { utc: Date; slot: QueueSlot };
  const nextForSlot = (slot: QueueSlot, after: Date): Candidate => ({
    utc: slotToNextUTCDate(slot.daysOfWeek, slot.hour, slot.minute, userTimezone, after),
    slot,
  });

  const heap: Candidate[] = activeSlots.map((s) => nextForSlot(s, fromDate));
  heap.sort((a, b) => a.utc.getTime() - b.utc.getTime());

  const maxIterations = 500;
  for (let i = 0; i < maxIterations && heap.length > 0; i++) {
    const first = heap.shift()!;
    if (!occupiedSet.has(normalizeUtc(first.utc)))
      return { utc: first.utc, slotId: first.slot.id };
    // Search from the taken instant itself: slotToNextUTCDateSingle treats an
    // occurrence at exactly `fromDate` as passed, so this yields the slot's
    // very next occurrence (tomorrow for a daily slot). Searching from a day
    // later would skip that one and fill the queue every other day.
    heap.push(nextForSlot(first.slot, first.utc));
    heap.sort((a, b) => a.utc.getTime() - b.utc.getTime());
  }
  return null;
}
