import { describe, expect, it, vi } from "vitest";

vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/lib/mail", () => ({ sendEmail: vi.fn() }));

const { dueQueueEmptyReminder, buildQueueEmptyEmail, QUEUE_EMPTY_COOLDOWN_MS } = await import(
  "../lib/queue-empty-reminder.js"
);

const now = new Date("2026-12-09T12:00:00Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600_000);
const base = {
  automationEmails: true,
  sentAt: null as string | null,
  lastScheduledPublishAt: hoursAgo(5),
  upcoming: 0,
  activeAccounts: 1,
};

describe("dueQueueEmptyReminder", () => {
  it("is due when the last scheduled post went out and nothing else is lined up", () => {
    expect(dueQueueEmptyReminder(base, now)).toBe(true);
  });

  it("waits an hour after the last post so a user still scheduling isn't nagged", () => {
    expect(dueQueueEmptyReminder({ ...base, lastScheduledPublishAt: hoursAgo(0.5) }, now)).toBe(false);
  });

  it("only targets people who scheduled recently (not publish-now users or lapsed ones)", () => {
    expect(dueQueueEmptyReminder({ ...base, lastScheduledPublishAt: null }, now)).toBe(false);
    expect(dueQueueEmptyReminder({ ...base, lastScheduledPublishAt: hoursAgo(80) }, now)).toBe(false);
  });

  it("stays quiet while anything is scheduled or queued", () => {
    expect(dueQueueEmptyReminder({ ...base, upcoming: 1 }, now)).toBe(false);
  });

  it("needs a usable account to schedule to", () => {
    expect(dueQueueEmptyReminder({ ...base, activeAccounts: 0 }, now)).toBe(false);
  });

  it("respects the Automation emails setting", () => {
    expect(dueQueueEmptyReminder({ ...base, automationEmails: false }, now)).toBe(false);
  });

  it("sends at most once per cooldown", () => {
    const recent = new Date(now.getTime() - QUEUE_EMPTY_COOLDOWN_MS + 3600_000).toISOString();
    const old = new Date(now.getTime() - QUEUE_EMPTY_COOLDOWN_MS - 3600_000).toISOString();
    expect(dueQueueEmptyReminder({ ...base, sentAt: recent }, now)).toBe(false);
    expect(dueQueueEmptyReminder({ ...base, sentAt: old }, now)).toBe(true);
    expect(dueQueueEmptyReminder({ ...base, sentAt: "not a date" }, now)).toBe(true);
  });
});

describe("buildQueueEmptyEmail", () => {
  it("escapes the name, links the composer and the settings opt-out", () => {
    const { subject, html } = buildQueueEmptyEmail({ name: "<i>Ana</i> Ruiz" });
    expect(subject).toMatch(/nothing scheduled/i);
    expect(html).toContain("Hi &lt;i&gt;Ana&lt;/i&gt;,");
    expect(html).toContain("https://social0.app/dashboard/new");
    expect(html).toContain("https://social0.app/dashboard/settings");
  });
});
