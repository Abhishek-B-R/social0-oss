/**
 * What /onboarding paints before it knows whether the user still needs it.
 * A failed status read is its own state: without it the loader never ends.
 */
export function onboardingGateState(s: {
  sessionPending: boolean;
  hasSession: boolean;
  statusPending: boolean;
  hasStatus: boolean;
  statusFailed: boolean;
  completed: boolean;
}): "loading" | "error" | "ready" {
  if (s.sessionPending || !s.hasSession || s.statusPending) return "loading";
  if (s.statusFailed || !s.hasStatus) return "error";
  return s.completed ? "loading" : "ready";
}
