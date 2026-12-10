import { escapeHtml } from "@social0/shared";
import { and, eq, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { db } from "@/db";
import { connectedAccounts, posts, queuedPosts, user, userSettings } from "@/db/schema";
import { sendEmail } from "@/lib/mail";

/**
 * "Your queue is empty" reminder. A scheduler user whose last scheduled post
 * just went out, with nothing else lined up, is the user most likely to
 * drift away. Buffer and Publer nudge here; this is our version.
 *
 * Due when, for one user:
 *   - Automation emails are on (same switch as the lifecycle emails),
 *   - a post with a schedule time was published 1–72 h ago,
 *   - nothing is scheduled, publishing or waiting in the queue,
 *   - at least one active account is connected,
 *   - and the last reminder (user_settings.lifecycle_emails.queueEmpty) is
 *     older than the cooldown.
 * Runs inside the existing every-10-minute lifecycle cron; no new schedule.
 */

const HOUR = 3_600_000;
const SETTLE_MS = 1 * HOUR;
const RECENT_MS = 72 * HOUR;
export const QUEUE_EMPTY_COOLDOWN_MS = 14 * 24 * HOUR;
export const QUEUE_EMPTY_KEY = "queueEmpty";

export type QueueEmptyCandidate = {
  automationEmails: boolean;
  /** ISO time of the last reminder, from lifecycle_emails.queueEmpty. */
  sentAt: string | null;
  lastScheduledPublishAt: Date | null;
  upcoming: number;
  activeAccounts: number;
};

export function dueQueueEmptyReminder(c: QueueEmptyCandidate, now: Date): boolean {
  if (!c.automationEmails) return false;
  if (c.activeAccounts <= 0 || c.upcoming > 0) return false;
  if (!c.lastScheduledPublishAt) return false;
  const since = now.getTime() - c.lastScheduledPublishAt.getTime();
  if (since < SETTLE_MS || since > RECENT_MS) return false;
  if (c.sentAt) {
    const last = Date.parse(c.sentAt);
    if (Number.isFinite(last) && now.getTime() - last < QUEUE_EMPTY_COOLDOWN_MS) return false;
  }
  return true;
}

const APP = "https://social0.app";

export function buildQueueEmptyEmail(input: { name: string | null }): {
  subject: string;
  html: string;
} {
  const first = escapeHtml(input.name?.trim().split(/\s+/)[0] || "there");
  const p = (s: string) => `<p style="margin:0 0 14px">${s}</p>`;
  const a = (href: string, label: string) => `<a href="${href}" style="color:#059669">${label}</a>`;
  const html = `<div style="font-family:-apple-system,Segoe UI,sans-serif;font-size:15px;line-height:1.55;color:#151513;max-width:560px">${[
    p(`Hi ${first},`),
    p("Your last scheduled post just went out, and there's nothing else scheduled or in your queue."),
    p(
      `Accounts that post on a steady rhythm grow faster than ones that post in bursts. Ten minutes now can cover your next week: ${a(`${APP}/dashboard/new`, "write a post")}, ${a(`${APP}/dashboard/bulk-tools`, "bulk import a batch")}, or ${a(`${APP}/dashboard/calendar`, "open your calendar")}.`,
    ),
    p(`Your best times to post are suggested in the composer under Schedule.`),
  ].join("")}<p style="margin:24px 0 0;font-size:12px;color:#8a8880">You get this at most once every two weeks. Turn it off with Automation emails in ${a(`${APP}/dashboard/settings/notifications`, "Settings")}.</p></div>`;
  return { subject: "Nothing scheduled after today", html };
}

/** Cron entry. Returns how many reminders went out. */
export async function runQueueEmptyReminders(now = new Date()): Promise<{
  sent: number;
  failed: number;
}> {
  const from = new Date(now.getTime() - RECENT_MS);
  const to = new Date(now.getTime() - SETTLE_MS);

  // Users whose scheduled posts went out recently: a small set each run.
  const recent = await db
    .select({
      userId: posts.userId,
      last: sql<Date>`max(${posts.scheduledAt})`.mapWith(posts.scheduledAt),
    })
    .from(posts)
    .where(
      and(
        isNotNull(posts.scheduledAt),
        inArray(posts.status, ["published", "partial"]),
        gte(posts.scheduledAt, from),
        lte(posts.scheduledAt, now),
        // Scheduled ahead, not "post again" / publish-now rows stamped at creation.
        sql`${posts.scheduledAt} > ${posts.createdAt} + interval '5 minutes'`,
      ),
    )
    .groupBy(posts.userId);
  const ids = recent.filter((r) => r.last && r.last <= to).map((r) => r.userId);
  if (ids.length === 0) return { sent: 0, failed: 0 };
  const lastBy = new Map(recent.map((r) => [r.userId, r.last]));

  const rows = await db
    .select({
      id: user.id,
      email: user.email,
      name: user.name,
      automationEmails: userSettings.automationEmails,
      sent: userSettings.lifecycleEmails,
      accounts: sql<number>`(select count(*)::int from ${connectedAccounts} where ${connectedAccounts.userId} = ${user.id} and ${connectedAccounts.isActive})`,
      upcoming: sql<number>`(
        (select count(*)::int from ${posts} where ${posts.userId} = ${user.id} and ${posts.status} in ('scheduled', 'publishing'))
        + (select count(*)::int from ${queuedPosts} where ${queuedPosts.userId} = ${user.id} and ${queuedPosts.status} in ('pending', 'processing'))
      )`,
    })
    .from(user)
    .leftJoin(userSettings, eq(userSettings.userId, user.id))
    .where(and(inArray(user.id, ids), eq(user.emailVerified, true)));

  let sent = 0;
  let failed = 0;
  for (const r of rows) {
    if (!r.email) continue;
    const sentAt = r.sent?.[QUEUE_EMPTY_KEY] ?? null;
    const due = dueQueueEmptyReminder(
      {
        automationEmails: r.automationEmails ?? true,
        sentAt,
        lastScheduledPublishAt: lastBy.get(r.id) ?? null,
        upcoming: r.upcoming,
        activeAccounts: r.accounts,
      },
      now,
    );
    if (!due) continue;
    const { subject, html } = buildQueueEmptyEmail({ name: r.name });
    try {
      // Day-bucketed key: Resend dedupes overlapping runs for 24 h.
      const day = now.toISOString().slice(0, 10);
      await sendEmail({ to: r.email, subject, html, idempotencyKey: `queue-empty-${r.id}-${day}` });
      const mark = JSON.stringify({ [QUEUE_EMPTY_KEY]: now.toISOString() });
      await db
        .insert(userSettings)
        .values({ userId: r.id, lifecycleEmails: { [QUEUE_EMPTY_KEY]: now.toISOString() } })
        .onConflictDoUpdate({
          target: userSettings.userId,
          set: { lifecycleEmails: sql`${userSettings.lifecycleEmails} || ${mark}::jsonb` },
        });
      sent++;
    } catch (err) {
      failed++;
      console.error("[queue-empty] send failed", r.id, String(err));
    }
  }
  return { sent, failed };
}
