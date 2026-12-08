import { describe, expect, it, vi } from "vitest";

vi.mock("../db/index.js", () => ({
  db: { query: { userSettings: { findFirst: vi.fn(async () => ({ timezone: "UTC" })) } } },
}));

import { resolveScheduledAt } from "../lib/resolve-scheduled-at.js";

describe("resolveScheduledAt wall times", () => {
  it.each(["2026-02-31T10:00:00+default", "2026-07-20T25:00:00+default", "2026-07-20T10:61:00+default"])(
    "refuses %s instead of rolling it over",
    async (input) => {
      expect(await resolveScheduledAt("user-1", input)).toMatchObject({ ok: false });
    },
  );

  it("still accepts a real wall time", async () => {
    const res = await resolveScheduledAt("user-1", "2026-07-20T10:00:00+default");
    expect(res).toEqual({ ok: true, utc: new Date("2026-07-20T10:00:00Z") });
  });
});

describe("resolveScheduledAt does not depend on the server's own zone", () => {
  it("accepts a wall time that falls in the host zone's DST gap", async () => {
    const previous = process.env.TZ;
    process.env.TZ = "America/New_York"; // 02:30 on 2026-03-08 does not exist here
    try {
      const res = await resolveScheduledAt("user-1", "2026-03-08T02:30:00+default");
      expect(res).toEqual({ ok: true, utc: new Date("2026-03-08T02:30:00Z") });
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });
});
