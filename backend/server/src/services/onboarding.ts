

import { db } from "@/db";
import { userSettings, connectedAccounts } from "@/db/schema";
import { eq, and, sql } from "drizzle-orm";
import { getSubscriptionForUser } from "@/lib/subscription";
import { isActiveTier } from "@social0/shared";
import { requireSessionUserId } from "@/lib/require-session-user";

/** Defaults when creating a new user_settings row (avoids relying on DB defaults after migrations). */
const NEW_USER_SETTINGS_DEFAULTS = {
  timezone: "UTC" as const,
  automationEmails: true,
  emailOnPostFailed: true,
  use24HourTimeFormat: false,
  dateFormat: "dd/MM/yyyy" as const,
  subscriptionTier: "free" as const,
  hasUsedTrial: false,
  onboardingCompleted: false,
  subscriptionCancelAtPeriodEnd: false,
  freePostsUsed: 0,
};

async function upsertUserSettings(
  userId: string,
  patch: Partial<typeof NEW_USER_SETTINGS_DEFAULTS> & {
    onboardingGoal?: string | null;
    onboardingCompleted?: boolean;
  },
): Promise<void> {
  const { onboardingGoal, onboardingCompleted, ...defaultsPatch } = patch;

  await db
    .insert(userSettings)
    .values({
      userId,
      ...NEW_USER_SETTINGS_DEFAULTS,
      ...defaultsPatch,
      ...(onboardingGoal !== undefined ? { onboardingGoal } : {}),
      ...(onboardingCompleted !== undefined ? { onboardingCompleted } : {}),
    })
    .onConflictDoUpdate({
      target: userSettings.userId,
      set: {
        ...(onboardingGoal !== undefined ? { onboardingGoal } : {}),
        ...(onboardingCompleted !== undefined ? { onboardingCompleted } : {}),
      },
    });
}

export type OnboardingStatus = {
  onboardingCompleted: boolean;
  onboardingGoal: string | null;
  hasSubscription: boolean;
  connectedAccountsCount: number;
  /** True until the user finishes onboarding (do not tie to connected account count). */
  shouldOnboard: boolean;
};

export async function getOnboardingStatus(): Promise<OnboardingStatus | null> {
  const userId = await requireSessionUserId();

  const [settingsRow, sub, accounts] = await Promise.all([
    db.query.userSettings.findFirst({
      where: eq(userSettings.userId, userId),
      columns: { onboardingCompleted: true, onboardingGoal: true },
    }),
    getSubscriptionForUser(userId),
    db
      .select({ id: connectedAccounts.id })
      .from(connectedAccounts)
      .where(
        and(
          eq(connectedAccounts.userId, userId),
          eq(connectedAccounts.isActive, true),
        ),
      ),
  ]);

  const onboardingCompleted = settingsRow?.onboardingCompleted ?? false;
  const hasSubscription = isActiveTier(sub.tier);
  const connectedAccountsCount = accounts.length;
  const shouldOnboard = !onboardingCompleted;

  return {
    onboardingCompleted,
    onboardingGoal: settingsRow?.onboardingGoal ?? null,
    hasSubscription,
    connectedAccountsCount,
    shouldOnboard,
  };
}

export async function setOnboardingGoal(goal: string): Promise<void> {
  const userId = await requireSessionUserId();

  await upsertUserSettings(userId, { onboardingGoal: goal });
}

export async function setOnboardingCompleted(): Promise<void> {
  const userId = await requireSessionUserId();

  await upsertUserSettings(userId, { onboardingCompleted: true });
}

/** Keep in sync with SIGNUP_SOURCES in frontend/src/features/onboarding/lib/sources.ts. */
export const SIGNUP_SOURCES = [
  "x",
  "google",
  "ai_chat",
  "youtube",
  "reddit",
  "linkedin",
  "friend",
  "blog",
  "directory",
  "agent_directory",
  "other",
] as const;

const ATTRIBUTION_KEYS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "ref",
  "referrer",
  "landing",
  "at",
] as const;

/** Untrusted client input: allow-listed keys, strings only, capped. */
export function cleanSignupInput(input: unknown): {
  source: string | null;
  attribution: Record<string, string> | null;
} {
  const o = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  let source: string | null = null;
  if (typeof o.source === "string") {
    const [kind, ...rest] = o.source.split(":");
    if ((SIGNUP_SOURCES as readonly string[]).includes(kind)) {
      const note = kind === "other" ? rest.join(":").trim().slice(0, 100) : "";
      source = note ? `other:${note}` : kind;
    }
  }
  let attribution: Record<string, string> | null = null;
  if (o.attribution && typeof o.attribution === "object") {
    const a = o.attribution as Record<string, unknown>;
    const picked: Record<string, string> = {};
    for (const k of ATTRIBUTION_KEYS) {
      if (typeof a[k] === "string" && a[k]) picked[k] = (a[k] as string).slice(0, 300);
    }
    if (Object.keys(picked).length) attribution = picked;
  }
  return { source, attribution };
}

/**
 * Onboarding step 1: "How did you hear about us?" plus the first-visit
 * attribution the SPA kept since the landing page. The answer can change;
 * attribution is first-touch, so it is written only once.
 */
export async function setSignupSource(input: unknown): Promise<void> {
  const userId = await requireSessionUserId();
  const { source, attribution } = cleanSignupInput(input);
  if (!source && !attribution) return;

  await db
    .insert(userSettings)
    .values({
      userId,
      ...NEW_USER_SETTINGS_DEFAULTS,
      signupSource: source,
      signupAttribution: attribution,
    })
    .onConflictDoUpdate({
      target: userSettings.userId,
      set: {
        ...(source ? { signupSource: source } : {}),
        ...(attribution
          ? {
              signupAttribution: sql`coalesce(${userSettings.signupAttribution}, ${JSON.stringify(attribution)}::jsonb)`,
            }
          : {}),
      },
    });
}
