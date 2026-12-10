
import { auth } from "@/lib/auth";
import { db } from "@/db";
import { forgetApiKeysForUser } from "@/lib/api-keys";
import {
  userSettings,
  connectedAccounts,
  account,
  user,
  session as sessionTable,
  apiKeys,
  userWebhookSubscriptions,
  queueSlots,
  queuedPosts,
  teams,
  teamMembers,
  legalAcceptances,
  captionSnippets,
} from "@/db/schema";
import { eq, and } from "drizzle-orm";
import { headers, cookies } from "../lib/http/request-cookies.js";
import { redirect } from "../lib/http/route-redirect.js";
import type { DateFormatKey } from "@social0/shared";
import { requireSessionUserId } from "@/lib/require-session-user";
import { isSafeOutboundUrl } from "@social0/shared";
import { isValidIanaTimezone } from "../lib/resolve-scheduled-at.js";
import { revokeAccountGrant } from "../lib/revoke-account-grant.js";
import DodoPayments from "dodopayments";
import { env } from "../lib/env.js";
import { listOpenDodoSubscriptions } from "../lib/billing-guards.js";
import { forceCancelDodoSubscription } from "../lib/billing-zombie-utils.js";

export type SettingsConnectionPayload = {
  id: string;
  platform: string;
  platformUsername: string | null;
  profileImageUrl: string | null;
  isTwitterPremium: boolean;
};

export async function loadSettingsPageData(): Promise<{
  displayName: string;
  email: string;
  image: string | null;
  settings: SettingsSnapshot;
  connections: SettingsConnectionPayload[];
  isCredentialUser: boolean;
}> {
  const userId = await requireSessionUserId();
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) throw new Error("Unauthorized");

  const [settings, connections, credentialAccount, profileRow] = await Promise.all([
    getUserSettingsSnapshot(),
    db.query.connectedAccounts.findMany({
      where: and(eq(connectedAccounts.userId, userId), eq(connectedAccounts.isActive, true)),
      columns: {
        id: true,
        platform: true,
        platformUsername: true,
        profileImageUrl: true,
        isTwitterPremium: true,
      },
    }),
    db.query.account.findFirst({
      where: and(eq(account.userId, userId), eq(account.providerId, "credential")),
      columns: { id: true },
    }),
    db.query.user.findFirst({
      where: eq(user.id, userId),
      columns: { name: true, image: true, email: true },
    }),
  ]);

  return {
    displayName: profileRow?.name ?? session.user.name ?? "",
    email: profileRow?.email ?? session.user.email ?? "",
    image: profileRow?.image ?? session.user.image ?? null,
    settings,
    connections: connections.map((c) => ({
      id: c.id,
      platform: c.platform,
      platformUsername: c.platformUsername,
      profileImageUrl: c.profileImageUrl,
      isTwitterPremium: c.isTwitterPremium ?? false,
    })),
    isCredentialUser: !!credentialAccount,
  };
}

export type SettingsSnapshot = {
  automationEmails: boolean;
  emailOnPostFailed: boolean;
  use24HourTimeFormat: boolean;
  dateFormat: DateFormatKey;
  timezone: string;
};

const DEFAULT_SETTINGS: SettingsSnapshot = {
  automationEmails: true,
  emailOnPostFailed: true,
  use24HourTimeFormat: false,
  dateFormat: "dd/MM/yyyy",
  timezone: "UTC",
};

/**
 * Valid IANA timezone from client (e.g. from Intl).
 *
 * This has to reject rather than store-and-hope: the value is later handed
 * straight to `date-fns-tz` / `Intl` by the queue and analytics paths, and an
 * unknown zone throws `RangeError` there — a stored bad value turns into 500s
 * on every queue read for that user.
 */
function sanitizeClientTimezone(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const tz = value.trim();
  if (tz.length > 60) return null;
  return isValidIanaTimezone(tz) ? tz : null;
}

async function getCurrentUserId() {
  const session = await auth.api.getSession({ headers: await headers() });
  return session?.user.id ?? null;
}

export async function getUserSettingsSnapshot(): Promise<SettingsSnapshot> {
  const userId = await getCurrentUserId();
  if (!userId) {
    return DEFAULT_SETTINGS;
  }

  const row = await db.query.userSettings.findFirst({
    where: eq(userSettings.userId, userId),
    columns: {
      automationEmails: true,
      emailOnPostFailed: true,
      use24HourTimeFormat: true,
      dateFormat: true,
      timezone: true,
    },
  });

  if (!row) {
    return DEFAULT_SETTINGS;
  }

  const dateFormat = row.dateFormat as DateFormatKey | null | undefined;
  const validDateFormat =
    dateFormat === "dd/MM/yyyy" ||
    dateFormat === "MM/dd/yyyy" ||
    dateFormat === "yyyy-MM-dd"
      ? dateFormat
      : DEFAULT_SETTINGS.dateFormat;

  const timezone =
    typeof row.timezone === "string" && row.timezone.trim().length > 0
      ? row.timezone.trim()
      : DEFAULT_SETTINGS.timezone;

  return {
    automationEmails: row.automationEmails ?? DEFAULT_SETTINGS.automationEmails,
    emailOnPostFailed:
      row.emailOnPostFailed ?? DEFAULT_SETTINGS.emailOnPostFailed,
    use24HourTimeFormat:
      row.use24HourTimeFormat ?? DEFAULT_SETTINGS.use24HourTimeFormat,
    dateFormat: validDateFormat,
    timezone,
  };
}

async function upsertSettings(
  values: Partial<SettingsSnapshot>,
  clientTimezone?: string | null,
): Promise<void> {
  const userId = await getCurrentUserId();
  if (!userId) {
    redirect("/");
  }

  const existing = await db.query.userSettings.findFirst({
    where: eq(userSettings.userId, userId),
    columns: { userId: true },
  });

  const defaultTz =
    values.timezone ??
    sanitizeClientTimezone(clientTimezone) ??
    DEFAULT_SETTINGS.timezone;

  if (existing) {
    await db
      .update(userSettings)
      .set(values)
      .where(eq(userSettings.userId, userId));
  } else {
    await db.insert(userSettings).values({
      userId,
      timezone: defaultTz,
      automationEmails: DEFAULT_SETTINGS.automationEmails,
      emailOnPostFailed: DEFAULT_SETTINGS.emailOnPostFailed,
      use24HourTimeFormat: DEFAULT_SETTINGS.use24HourTimeFormat,
      dateFormat: DEFAULT_SETTINGS.dateFormat,
      ...values,
    });
  }

}

export async function updateDisplayName(formData: FormData): Promise<void> {
  const sessionHeaders = await headers();
  const session = await auth.api.getSession({ headers: sessionHeaders });
  if (!session) {
    redirect("/");
  }

  const displayName = String(formData.get("displayName") ?? "").trim();
  if (!displayName) {
    return;
  }

  await auth.api.updateUser({
    headers: sessionHeaders,
    body: { name: displayName },
  });

}

export async function updateUserImage(imageUrl: string): Promise<{ error?: string }> {
  const sessionHeaders = await headers();
  const session = await auth.api.getSession({ headers: sessionHeaders });
  if (!session) {
    return { error: "Unauthorized" };
  }
  const url = String(imageUrl ?? "").trim();
  if (!url) {
    return { error: "Image URL is required" };
  }
  if (
    !isSafeOutboundUrl(url, {
      httpsOnly: process.env.NODE_ENV === "production",
    })
  ) {
    return { error: "Image URL must be a public HTTPS address." };
  }
  try {
    await auth.api.updateUser({
      headers: sessionHeaders,
      body: { image: url },
    });
    return {};
  } catch {
    return { error: "Failed to update avatar" };
  }
}

export async function updateConnectionAvatar(
  connectedAccountId: string,
  profileImageUrl: string,
): Promise<{ error?: string }> {
  const userId = await getCurrentUserId();
  if (!userId) {
    return { error: "Unauthorized" };
  }
  const url = String(profileImageUrl ?? "").trim();
  if (!url) {
    return { error: "Image URL is required" };
  }
  if (
    !isSafeOutboundUrl(url, {
      httpsOnly: process.env.NODE_ENV === "production",
    })
  ) {
    return { error: "Image URL must be a public HTTPS address." };
  }
  try {
    const [updated] = await db
      .update(connectedAccounts)
      .set({
        profileImageUrl: url,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(connectedAccounts.id, connectedAccountId),
          eq(connectedAccounts.userId, userId),
        ),
      )
      .returning({ id: connectedAccounts.id });
    if (!updated) {
      return { error: "Connection not found or access denied" };
    }
    return {};
  } catch {
    return { error: "Failed to update avatar" };
  }
}

export async function updateAutomationEmails(formData: FormData): Promise<void> {
  const clientTimezone = formData.get("clientTimezone");
  await upsertSettings(
    {
      automationEmails: formData.get("automationEmails") === "on",
      emailOnPostFailed: formData.get("emailOnPostFailed") === "on",
    },
    typeof clientTimezone === "string" ? clientTimezone : undefined,
  );
}

export async function updatePlatformPreferences(formData: FormData): Promise<void> {
  const dateFormatRaw = formData.get("dateFormat");
  const dateFormat =
    dateFormatRaw === "dd/MM/yyyy" ||
    dateFormatRaw === "MM/dd/yyyy" ||
    dateFormatRaw === "yyyy-MM-dd"
      ? dateFormatRaw
      : undefined;
  const clientTimezone = formData.get("clientTimezone");
  await upsertSettings(
    {
      use24HourTimeFormat: formData.get("use24HourTimeFormat") === "on",
      ...(dateFormat !== undefined && { dateFormat }),
    },
    typeof clientTimezone === "string" ? clientTimezone : undefined,
  );
}

export async function updateTimezone(
  formData: FormData,
): Promise<{ error?: string }> {
  const tz = formData.get("timezone");
  const requested = typeof tz === "string" ? tz.trim() : "";
  if (requested && !sanitizeClientTimezone(requested)) {
    return { error: "Unknown timezone. Pick one from the list." };
  }
  const timezone = requested || "UTC";
  const clientTimezone = formData.get("clientTimezone");
  await upsertSettings(
    { timezone },
    typeof clientTimezone === "string" ? clientTimezone : undefined,
  );
  return {};
}

export async function signOutAllDevices(): Promise<{ success: true }> {
  const sessionHeaders = await headers();
  const session = await auth.api.getSession({
    headers: sessionHeaders,
    query: { disableCookieCache: true },
  });
  if (!session) {
    redirect("/");
  }

  await auth.api.revokeSessions({
    headers: sessionHeaders,
  });

  await auth.api.signOut({
    headers: sessionHeaders,
  });

  return { success: true };
}

export type DeleteAccountResult =
  | { success: true }
  | { success: false; error: string };

/**
 * Close the signed-in user's Social0 account.
 *
 * Removes identity + access (auth, settings, connections, teams, API keys,
 * webhooks, queues). Keeps post/media history in the DB (posts stay linked to
 * an anonymized user row so FKs remain valid).
 */
export async function deleteAccount(
  confirmation: string,
): Promise<DeleteAccountResult> {
  if (typeof confirmation !== "string" || confirmation.trim() !== "DELETE") {
    return {
      success: false,
      error: "Type DELETE to confirm permanent account deletion.",
    };
  }

  const sessionHeaders = await headers();
  const session = await auth.api.getSession({
    headers: sessionHeaders,
    query: { disableCookieCache: true },
  });
  if (!session?.user?.id) {
    return { success: false, error: "Unauthorized" };
  }

  const userId = session.user.id;

  // Billing first, while the user can still sign in and retry: once the
  // account is gone there is no way back to the billing portal, so an
  // uncancelled subscription would bill forever.
  const billingRow = await db.query.userSettings.findFirst({
    where: eq(userSettings.userId, userId),
    columns: { subscriptionId: true, customerId: true },
  });
  const billing = await cancelDodoSubscriptionsForDeletion(
    session.user.email ?? "",
    billingRow?.subscriptionId ?? null,
    billingRow?.customerId ?? null,
  );
  if (!billing.ok) {
    return {
      success: false,
      error:
        "We could not cancel your subscription, so your account was not deleted. Try again, or contact support.",
    };
  }

  // Kill sessions (Postgres + Redis secondary storage) while the user still exists.
  try {
    await auth.api.revokeSessions({ headers: sessionHeaders });
  } catch (err) {
    console.warn("[deleteAccount] revokeSessions failed:", err);
  }
  try {
    await auth.api.signOut({ headers: sessionHeaders });
  } catch (err) {
    console.warn("[deleteAccount] signOut failed:", err);
  }
  try {
    await clearBetterAuthCookies();
  } catch {
    /* best effort */
  }

  const accounts = await db.query.connectedAccounts.findMany({
    where: eq(connectedAccounts.userId, userId),
    columns: {
      id: true,
      userId: true,
      platform: true,
      platformUserId: true,
      encryptedAccessToken: true,
      encryptedRefreshToken: true,
    },
  });

  // Every row of this user goes below, but a teammate's personal connection
  // can share a grant with one of them (team rows are stored under the
  // owner's id even when an admin did the OAuth). Best effort, never throws.
  const removingWith = new Set(accounts.map((row) => row.id));
  for (const row of accounts) {
    await revokeAccountGrant(row, { removingWith });
  }

  try {
    // Access + account surface (not posts / media / publications).
    await db
      .delete(connectedAccounts)
      .where(eq(connectedAccounts.userId, userId));
    await db.delete(apiKeys).where(eq(apiKeys.userId, userId));
    forgetApiKeysForUser(userId);
    await db
      .delete(userWebhookSubscriptions)
      .where(eq(userWebhookSubscriptions.userId, userId));
    await db.delete(queuedPosts).where(eq(queuedPosts.userId, userId));
    await db.delete(queueSlots).where(eq(queueSlots.userId, userId));
    // Saved captions can hold personal text. Best effort: a database that
    // hasn't run 0052 yet must not block account deletion.
    await db
      .delete(captionSnippets)
      .where(eq(captionSnippets.userId, userId))
      .catch((err: unknown) =>
        console.warn("[deleteAccount] caption snippets not deleted:", String(err)),
      );
    await db.delete(teamMembers).where(eq(teamMembers.userId, userId));
    // Owned teams cascade to workspaces / invites / members.
    await db.delete(teams).where(eq(teams.ownerUserId, userId));
    await db.delete(userSettings).where(eq(userSettings.userId, userId));
    await db.delete(legalAcceptances).where(eq(legalAcceptances.userId, userId));
    await db.delete(sessionTable).where(eq(sessionTable.userId, userId));
    await db.delete(account).where(eq(account.userId, userId));

    // Keep the user row so historical posts stay valid; wipe PII / login.
    const deletedEmail = `deleted+${userId}@deleted.social0.invalid`;
    await db
      .update(user)
      .set({
        email: deletedEmail,
        name: "Deleted account",
        image: null,
        emailVerified: false,
        updatedAt: new Date(),
      })
      .where(eq(user.id, userId));
  } catch (err) {
    console.error("[deleteAccount] failed:", err);
    return {
      success: false,
      error: "Failed to delete account. Please contact support.",
    };
  }

  return { success: true };
}

function isDodoNotFound(err: unknown): boolean {
  return (
    err instanceof DodoPayments.NotFoundError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { status?: unknown }).status === 404)
  );
}

/**
 * Cancel every Dodo subscription the user could still be charged on before
 * their account is deleted.
 *
 * The stored `subscriptionId` is not enough: it is null while a sub is
 * on_hold, after a local revert, or after an expiry read, and Dodo keeps
 * retrying those. So every open sub for the user's email and customer is
 * listed (strictly: a list that could not finish is a failure) and each one
 * goes through `forceCancelDodoSubscription`, which tries the cancel shapes an
 * on_hold sub accepts. Any failure is returned so the caller aborts.
 */
async function cancelDodoSubscriptionsForDeletion(
  email: string,
  storedSubscriptionId: string | null,
  customerId: string | null,
): Promise<{ ok: true } | { ok: false }> {
  const apiKey = env.DODO_PAYMENTS_API_KEY ?? "";
  if (!apiKey) {
    // No Dodo configured (local dev): nothing here can bill anyone.
    if (storedSubscriptionId) {
      console.warn(
        "[deleteAccount] DODO_PAYMENTS_API_KEY unset; not cancelling",
        storedSubscriptionId,
      );
    }
    return { ok: true };
  }

  const toCancel = new Set<string>();
  try {
    const listed = [
      ...(email
        ? await listOpenDodoSubscriptions(email, null, { throwOnError: true })
        : []),
      ...(customerId
        ? await listOpenDodoSubscriptions(email, customerId, {
            throwOnError: true,
          })
        : []),
    ];
    for (const sub of listed) toCancel.add(sub.subscriptionId);

    // The stored id may be on a product the list does not cover. Cancel it
    // unless Dodo says it does not exist (a stale id must not block deletion).
    if (storedSubscriptionId && !toCancel.has(storedSubscriptionId)) {
      const client = new DodoPayments({
        bearerToken: apiKey,
        environment: env.DODO_PAYMENTS_ENVIRONMENT ?? "test_mode",
      });
      try {
        await client.subscriptions.retrieve(storedSubscriptionId);
        toCancel.add(storedSubscriptionId);
      } catch (err) {
        if (!isDodoNotFound(err)) throw err;
      }
    }
  } catch (err) {
    console.error("[deleteAccount] could not resolve open Dodo subscriptions:", err);
    return { ok: false };
  }

  let ok = true;
  for (const subscriptionId of toCancel) {
    const result = await forceCancelDodoSubscription(subscriptionId);
    if (!result.ok) {
      console.error("[deleteAccount] Dodo cancel failed:", {
        subscriptionId,
        message: result.message,
      });
      ok = false;
    }
  }
  return ok ? { ok: true } : { ok: false };
}

const BETTER_AUTH_COOKIE_NAMES = [
  "better-auth.session_token",
  "__Secure-better-auth.session_token",
  "better-auth.session_data",
  "__Secure-better-auth.session_data",
] as const;

async function clearBetterAuthCookies(): Promise<void> {
  const jar = await cookies();
  for (const name of BETTER_AUTH_COOKIE_NAMES) {
    jar.delete(name);
  }
}
