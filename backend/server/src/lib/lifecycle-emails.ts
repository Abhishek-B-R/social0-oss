import { escapeHtml } from "@social0/shared";
import { and, eq, gte, lte, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { connectedAccounts, posts, user, userSettings } from "@/db/schema";
import { sendEmail } from "@/lib/mail";
import { PLATFORMS } from "@/lib/platforms";

/**
 * Founder lifecycle emails (plain notes from Abhishek, replies go to him):
 *   welcome    10 min after signup
 *   noAccount  24 h after signup, no connected account
 *   noPost     3 days after signup, an account but no post yet
 * Each goes once per user (user_settings.lifecycle_emails) and only inside a
 * window after signup, so users who signed up before this shipped get none.
 * "Automation emails" off in Settings stops all three.
 */
export type LifecycleKind = "welcome" | "noAccount" | "noPost";

const MIN = 60_000;
const HOUR = 60 * MIN;
const WINDOWS: Record<LifecycleKind, [number, number]> = {
  welcome: [10 * MIN, 24 * HOUR],
  noAccount: [24 * HOUR, 48 * HOUR],
  noPost: [72 * HOUR, 96 * HOUR],
};

export type LifecycleCandidate = {
  createdAt: Date;
  sent: Record<string, string>;
  automationEmails: boolean;
  accounts: number;
  posts: number;
};

/** Which email (if any) is due for this user right now. */
export function dueLifecycleEmail(
  c: LifecycleCandidate,
  now: Date,
): LifecycleKind | null {
  if (!c.automationEmails) return null;
  const age = now.getTime() - c.createdAt.getTime();
  const inWindow = (k: LifecycleKind) =>
    !c.sent[k] && age >= WINDOWS[k][0] && age < WINDOWS[k][1];
  if (inWindow("noPost") && c.accounts > 0 && c.posts === 0) return "noPost";
  if (inWindow("noAccount") && c.accounts === 0) return "noAccount";
  if (inWindow("welcome")) return "welcome";
  return null;
}

const SETTINGS_URL = "https://social0.app/dashboard/settings";

function wrap(paragraphs: string[]): string {
  const body = paragraphs
    .map((p) => `<p style="margin:0 0 14px">${p}</p>`)
    .join("");
  return `<div style="font-family:-apple-system,Segoe UI,sans-serif;font-size:15px;line-height:1.55;color:#151513;max-width:560px">${body}<p style="margin:24px 0 0;font-size:12px;color:#8a8880">Don't want these? Turn off Automation emails in <a href="${SETTINGS_URL}" style="color:#8a8880">Settings</a>.</p></div>`;
}

function link(url: string): string {
  return `<a href="https://${url}">${url}</a>`;
}

export function buildLifecycleEmail(
  kind: LifecycleKind,
  input: { name: string | null; network?: string | null },
): { subject: string; html: string } {
  const first = escapeHtml(input.name?.trim().split(/\s+/)[0] || "there");
  switch (kind) {
    case "welcome":
      return {
        subject: "Quick question",
        html: wrap([
          `Hey ${first},`,
          "I'm Abhishek, I build Social0 on my own. Thanks for signing up.",
          "What made you try it today? Just hit reply, I read every email myself.",
          "If anything breaks while connecting an account, reply with what you saw and I'll fix it with you.",
          "Abhishek",
        ]),
      };
    case "noAccount":
      return {
        subject: "Stuck connecting an account?",
        html: wrap([
          `Hey ${first},`,
          `You signed up yesterday but haven't connected an account yet. X, LinkedIn and Bluesky take about 30 seconds: ${link("social0.app/dashboard/connections")}`,
          "If a network gave you an error, reply with a screenshot and I'll look at it today.",
          "Abhishek",
        ]),
      };
    case "noPost": {
      const network = escapeHtml(input.network || "social");
      return {
        subject: "Your first post",
        html: wrap([
          `Hey ${first},`,
          `Your ${network} account is connected, but nothing has gone out yet. Write one post and schedule it for tomorrow morning: ${link("social0.app/dashboard/composer")}`,
          `Prefer Claude or ChatGPT? Connect Social0 to them and ask it to post for you: ${link("social0.app/mcp")}`,
          "Abhishek",
        ]),
      };
    }
  }
}

function platformName(id: string | null | undefined): string | null {
  if (!id) return null;
  return PLATFORMS.find((p) => p.id === id)?.name ?? id;
}

/** Cron entry (every 10 min). Returns how many emails went out. */
export async function runLifecycleEmails(now = new Date()): Promise<{
  sent: number;
  failed: number;
}> {
  const oldest = new Date(now.getTime() - WINDOWS.noPost[1]);
  const newest = new Date(now.getTime() - WINDOWS.welcome[0]);

  const rows = await db
    .select({
      id: user.id,
      email: user.email,
      name: user.name,
      createdAt: user.createdAt,
      automationEmails: userSettings.automationEmails,
      sent: userSettings.lifecycleEmails,
      accounts: sql<number>`(select count(*)::int from ${connectedAccounts} where ${connectedAccounts.userId} = ${user.id} and ${connectedAccounts.isActive})`,
      network: sql<string | null>`(select ${connectedAccounts.platform}::text from ${connectedAccounts} where ${connectedAccounts.userId} = ${user.id} and ${connectedAccounts.isActive} limit 1)`,
      posts: sql<number>`(select count(*)::int from ${posts} where ${posts.userId} = ${user.id} and ${posts.status} <> 'draft')`,
    })
    .from(user)
    .leftJoin(userSettings, eq(userSettings.userId, user.id))
    .where(
      and(
        eq(user.emailVerified, true),
        gte(user.createdAt, oldest),
        lte(user.createdAt, newest),
        ne(user.email, ""),
      ),
    );

  let sent = 0;
  let failed = 0;
  for (const r of rows) {
    if (!r.createdAt) continue;
    const kind = dueLifecycleEmail(
      {
        createdAt: r.createdAt,
        sent: r.sent ?? {},
        automationEmails: r.automationEmails ?? true,
        accounts: r.accounts,
        posts: r.posts,
      },
      now,
    );
    if (!kind) continue;
    const { subject, html } = buildLifecycleEmail(kind, {
      name: r.name,
      network: platformName(r.network),
    });
    try {
      // Resend dedupes this key for 24h, so an overlapping run can't double-send.
      await sendEmail({ to: r.email, subject, html, idempotencyKey: `lifecycle-${kind}-${r.id}` });
      const mark = JSON.stringify({ [kind]: now.toISOString() });
      await db
        .insert(userSettings)
        .values({ userId: r.id, lifecycleEmails: { [kind]: now.toISOString() } })
        .onConflictDoUpdate({
          target: userSettings.userId,
          set: { lifecycleEmails: sql`${userSettings.lifecycleEmails} || ${mark}::jsonb` },
        });
      sent++;
    } catch (err) {
      failed++;
      console.error("[lifecycle-emails] send failed", kind, r.id, String(err));
    }
  }
  return { sent, failed };
}
