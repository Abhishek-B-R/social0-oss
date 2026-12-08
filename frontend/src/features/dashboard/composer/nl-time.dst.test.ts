import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fromWall, parseNaturalTime, wallParts } from "./nl-time";

/**
 * The schedule picker works in the profile timezone, which need not be the
 * browser's. A wall time that falls in the *browser's* DST gap still exists
 * in the profile zone and must not move by an hour.
 *
 * 2026-03-08 02:30 does not exist in New York (clocks jump 02:00 → 03:00),
 * but it is an ordinary time in London.
 */
describe("schedule wall time when the browser zone has a DST gap", () => {
  const previousTz = process.env.TZ;

  beforeAll(() => {
    process.env.TZ = "America/New_York";
  });

  afterAll(() => {
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
  });

  it("fromWall keeps 02:30 London on New York's spring-forward day", () => {
    const at = fromWall("Europe/London", 2026, 2, 8, 2, 30);
    expect(at.toISOString()).toBe("2026-03-08T02:30:00.000Z");
  });

  it("wallParts shows 02:30 London for that instant", () => {
    const p = wallParts(new Date("2026-03-08T02:30:00.000Z"), "Europe/London");
    expect(p).toEqual({ year: 2026, month: 2, day: 8, hour: 2, minute: 30 });
  });

  it("fromWall still normalises day overflow (day + 1 at month end)", () => {
    const at = fromWall("Europe/London", 2026, 0, 32, 9, 0);
    expect(at.toISOString()).toBe("2026-02-01T09:00:00.000Z");
  });

  it("parseNaturalTime reads '2026-03-08 2:30' as 02:30 London", () => {
    const at = parseNaturalTime("2026-03-08 2:30", {
      timezone: "Europe/London",
      now: new Date("2026-03-01T12:00:00.000Z"),
    });
    expect(at?.toISOString()).toBe("2026-03-08T02:30:00.000Z");
  });
});

describe("parseNaturalTime basics in the profile zone", () => {
  const now = new Date("2026-06-10T12:00:00.000Z"); // 08:00 in New York
  const opts = { timezone: "America/New_York", now };

  it("a time later today stays today", () => {
    expect(parseNaturalTime("9am", opts)?.toISOString()).toBe(
      "2026-06-10T13:00:00.000Z",
    );
  });

  it("a time already passed today moves to tomorrow", () => {
    expect(parseNaturalTime("7am", opts)?.toISOString()).toBe(
      "2026-06-11T11:00:00.000Z",
    );
  });

  it("'today' alone is the next whole hour", () => {
    expect(parseNaturalTime("today", opts)?.toISOString()).toBe(
      "2026-06-10T13:00:00.000Z",
    );
  });

  it("'tomorrow' alone defaults to 9 AM", () => {
    expect(parseNaturalTime("tomorrow", opts)?.toISOString()).toBe(
      "2026-06-11T13:00:00.000Z",
    );
  });
});
