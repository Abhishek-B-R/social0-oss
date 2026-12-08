import { describe, expect, it } from "vitest";
import { onboardingGateState } from "./onboarding-gate";

const base = {
  sessionPending: false,
  hasSession: true,
  statusPending: false,
  hasStatus: true,
  statusFailed: false,
  completed: false,
};

describe("onboardingGateState", () => {
  it("keeps the loader while the session or status is loading", () => {
    expect(onboardingGateState({ ...base, sessionPending: true })).toBe("loading");
    expect(onboardingGateState({ ...base, statusPending: true, hasStatus: false })).toBe("loading");
  });

  it("shows an error (not the loader forever) when the status call failed or returned null", () => {
    expect(onboardingGateState({ ...base, hasStatus: false, statusFailed: true })).toBe("error");
    expect(onboardingGateState({ ...base, hasStatus: false })).toBe("error");
  });

  it("holds the loader for a completed user (redirect in flight) and shows onboarding otherwise", () => {
    expect(onboardingGateState({ ...base, completed: true })).toBe("loading");
    expect(onboardingGateState(base)).toBe("ready");
  });
});
