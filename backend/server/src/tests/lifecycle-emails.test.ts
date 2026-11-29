import { describe, expect, it, vi } from "vitest";

vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/lib/mail", () => ({ sendEmail: vi.fn() }));

const { dueLifecycleEmail, buildLifecycleEmail } = await import("../lib/lifecycle-emails.js");
const { cleanSignupInput } = await import("../services/onboarding.js");

const now = new Date("2026-12-01T12:00:00Z");
const ago = (h: number) => new Date(now.getTime() - h * 3600_000);
const base = { sent: {}, automationEmails: true, accounts: 0, posts: 0 };

describe("dueLifecycleEmail", () => {
  it("welcome after 10 min, not before, once", () => {
    expect(dueLifecycleEmail({ ...base, createdAt: ago(0.1) }, now)).toBe(null);
    expect(dueLifecycleEmail({ ...base, createdAt: ago(0.2) }, now)).toBe("welcome");
    expect(dueLifecycleEmail({ ...base, createdAt: ago(1), sent: { welcome: "x" } }, now)).toBe(null);
  });
  it("noAccount only with zero accounts in the 24-48h window", () => {
    expect(dueLifecycleEmail({ ...base, createdAt: ago(30) }, now)).toBe("noAccount");
    expect(dueLifecycleEmail({ ...base, createdAt: ago(30), accounts: 1 }, now)).toBe(null);
  });
  it("noPost only with an account and no posts at 72-96h", () => {
    expect(dueLifecycleEmail({ ...base, createdAt: ago(80), accounts: 2 }, now)).toBe("noPost");
    expect(dueLifecycleEmail({ ...base, createdAt: ago(80), accounts: 2, posts: 1 }, now)).toBe(null);
  });
  it("old signups and opted-out users get nothing", () => {
    expect(dueLifecycleEmail({ ...base, createdAt: ago(200) }, now)).toBe(null);
    expect(dueLifecycleEmail({ ...base, createdAt: ago(1), automationEmails: false }, now)).toBe(null);
  });
});

describe("buildLifecycleEmail", () => {
  it("escapes the name and uses the first word", () => {
    const { html } = buildLifecycleEmail("welcome", { name: "<b>Sam</b> Lee" });
    expect(html).toContain("Hey &lt;b&gt;Sam&lt;/b&gt;,");
  });
});

describe("cleanSignupInput", () => {
  it("allow-lists sources and attribution keys", () => {
    expect(cleanSignupInput({ source: "x" }).source).toBe("x");
    expect(cleanSignupInput({ source: "hacker" }).source).toBe(null);
    expect(cleanSignupInput({ source: "other: a podcast " }).source).toBe("other:a podcast");
    expect(
      cleanSignupInput({ attribution: { utm_source: "x", evil: "1", landing: 5 } }).attribution,
    ).toEqual({ utm_source: "x" });
  });
});
