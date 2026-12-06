/**
 * Cloudflare Cron → Social0 Fastify `/api/cron/*` (enqueues BullMQ → background-worker).
 * Also the external watchdog: runs on Cloudflare, so it still alerts when the
 * API VM itself is down.
 *
 * API_BASE_URL must be the **API host** (e.g. https://api.social0.app), not the SPA.
 */
export interface Env {
  CRON_SECRET: string;
  API_BASE_URL: string;
  /** Alerting (optional: without these the watchdog only logs). */
  RESEND_API_KEY?: string;
  ALERT_EMAIL?: string;
  ALERT_FROM?: string;
  /** Where the low X API credit email goes (falls back to ALERT_EMAIL). */
  BILLING_ALERT_EMAIL?: string;
  ALERTS?: KVNamespace;
}

const CRON_JOBS: Record<string, readonly string[]> = {
  "*/5 * * * *": ["publish-scheduled", "autoplug"],
  "*/10 * * * *": ["repost", "lifecycle-emails", "tiktok-reconcile"],
  "0 6 * * *": ["token-health", "billing-zombie-cleanup", "agency-extra-accounts"],
};

/** API down this many minutes in a row before an email (one blip isn't an outage). */
export const DOWN_ALERT_AFTER_CHECKS = 2;
/** At most one publish-failure email per this many seconds. */
const PUBLISH_ALERT_COOLDOWN_SEC = 3 * 60 * 60;
/** Email when the X API pay-per-use balance drops below this (USD); again daily while low. */
export const X_CREDITS_ALERT_USD = 3;

function apiBase(env: Env): string {
  const base = env.API_BASE_URL?.replace(/\/$/, "");
  if (!base || !env.CRON_SECRET) throw new Error("API_BASE_URL and CRON_SECRET must be set");
  return base;
}

async function hitCron(env: Env, job: string): Promise<Response> {
  return fetch(`${apiBase(env)}/api/cron/${job}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
  });
}

async function sendAlert(env: Env, subject: string, text: string, to = env.ALERT_EMAIL): Promise<void> {
  if (!env.RESEND_API_KEY || !to) {
    console.warn("[social0-cron] alert not emailed (RESEND_API_KEY / ALERT_EMAIL unset):", subject);
    return;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: env.ALERT_FROM ?? "Social0 alerts <abhishek@social0.app>",
      to: [to],
      subject,
      text,
    }),
  });
  if (!res.ok) console.error("[social0-cron] alert email failed", res.status, await res.text().catch(() => ""));
}

async function apiHealthy(env: Env): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`${apiBase(env)}/health`, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) return true;
    } catch {
      // timeout / network: try once more
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 3_000));
  }
  return false;
}

export type UptimeState = { fails: number; downSince: string | null; alerted: boolean };

/** Pure transition for the uptime watchdog: new state, and what to email. */
export function nextUptimeState(
  prev: UptimeState,
  healthy: boolean,
  now: Date,
): { state: UptimeState; email: { subject: string; text: string } | null } {
  if (healthy) {
    const email =
      prev.alerted && prev.downSince
        ? {
            subject: "✅ Social0 API is back up",
            text: `api.social0.app answers again. It was down for about ${Math.max(
              1,
              Math.round((now.getTime() - Date.parse(prev.downSince)) / 60_000),
            )} min (since ${prev.downSince}).`,
          }
        : null;
    return { state: { fails: 0, downSince: null, alerted: false }, email };
  }
  const fails = prev.fails + 1;
  const downSince = prev.downSince ?? now.toISOString();
  if (!prev.alerted && fails >= DOWN_ALERT_AFTER_CHECKS) {
    return {
      state: { fails, downSince, alerted: true },
      email: {
        subject: "🔴 Social0 API is down",
        text: `api.social0.app/health has failed ${fails} checks in a row since ${downSince}. Users can't log in, post or load the dashboard. Check the VM (pm2 ls, nginx) and the latest deploy run.`,
      },
    };
  }
  return { state: { fails, downSince, alerted: prev.alerted }, email: null };
}

async function watchUptime(env: Env): Promise<void> {
  const key = "uptime:api";
  const prev = ((await env.ALERTS?.get(key, "json")) as UptimeState | null) ?? {
    fails: 0,
    downSince: null,
    alerted: false,
  };
  const healthy = await apiHealthy(env);
  const { state, email } = nextUptimeState(prev, healthy, new Date());
  if (!healthy) console.error("[social0-cron] API health check failed", JSON.stringify(state));
  // Only write on change: KV writes are the scarce resource, not reads.
  if (JSON.stringify(state) !== JSON.stringify(prev)) await env.ALERTS?.put(key, JSON.stringify(state));
  if (email) await sendAlert(env, email.subject, email.text);
}

type PublishHealth = {
  windowMinutes: number;
  finished: number;
  failed: number;
  failureRate: number;
  stuck: number;
  topErrors: { platform: string; error: string; count: number }[];
  alert: boolean;
};

async function watchPublishing(env: Env): Promise<void> {
  const res = await hitCron(env, "publish-health");
  if (!res.ok) {
    console.error("[social0-cron] publish-health failed", res.status);
    return;
  }
  const h = (await res.json()) as PublishHealth;
  console.log("[social0-cron] publish-health", JSON.stringify(h));
  if (!h.alert || (await env.ALERTS?.get("publish:alerted"))) return;
  await env.ALERTS?.put("publish:alerted", new Date().toISOString(), {
    expirationTtl: PUBLISH_ALERT_COOLDOWN_SEC,
  });
  const lines = h.topErrors.map((e) => `- ${e.platform} × ${e.count}: ${e.error}`).join("\n");
  await sendAlert(
    env,
    `⚠️ Social0: ${h.failed} posts failed in the last hour`,
    `${h.failed} of ${h.finished} deliveries failed in the last ${h.windowMinutes} min (${Math.round(
      h.failureRate * 100,
    )}%). ${h.stuck} stuck in "publishing" for 20+ min.\n\nTop errors:\n${lines || "(none)"}\n\nNext alert at most every 3 hours.`,
  );
}

async function watchXCredits(env: Env): Promise<void> {
  const res = await hitCron(env, "x-credits");
  if (!res.ok) {
    console.error("[social0-cron] x-credits failed", res.status, (await res.text().catch(() => "")).slice(0, 200));
    return;
  }
  const { totalBalance } = (await res.json()) as { totalBalance: number };
  console.log("[social0-cron] x-credits", totalBalance);
  const key = "xcredits:alerted";
  if (totalBalance >= X_CREDITS_ALERT_USD) {
    if (await env.ALERTS?.get(key)) await env.ALERTS?.delete(key);
    return;
  }
  if (await env.ALERTS?.get(key)) return;
  await env.ALERTS?.put(key, new Date().toISOString(), { expirationTtl: 24 * 60 * 60 });
  await sendAlert(
    env,
    `💳 X API credits low: $${totalBalance.toFixed(2)} left`,
    `Social0's X API balance is $${totalBalance.toFixed(2)} (alert below $${X_CREDITS_ALERT_USD}). When it reaches $0 every X post fails with "credits depleted".\n\nTop up at https://console.x.com (Billing). Indian cards can't auto-recharge, so buy credits manually.\n\nYou'll get this again in 24 hours if it's still low.`,
    env.BILLING_ALERT_EMAIL ?? env.ALERT_EMAIL,
  );
}

export default {
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    if (controller.cron === "* * * * *") {
      ctx.waitUntil(watchUptime(env).catch((e: unknown) => console.error("[social0-cron] uptime", String(e))));
      return;
    }

    const jobs = CRON_JOBS[controller.cron];
    if (!jobs) {
      console.error(`[social0-cron] unknown schedule: ${controller.cron}`);
      return;
    }
    if (controller.cron === "*/10 * * * *") {
      ctx.waitUntil(
        watchPublishing(env).catch((e: unknown) => console.error("[social0-cron] publish-health", String(e))),
      );
      // Hourly is plenty for the balance: the first */10 run of each hour.
      if (new Date(controller.scheduledTime).getUTCMinutes() < 10) {
        ctx.waitUntil(watchXCredits(env).catch((e: unknown) => console.error("[social0-cron] x-credits", String(e))));
      }
    }

    for (const job of jobs) {
      ctx.waitUntil(
        hitCron(env, job)
          .then(async (res) => {
            if (!res.ok) {
              const body = await res.text().catch(() => "");
              console.error(
                `[social0-cron] ${job} failed`,
                res.status,
                body.slice(0, 300),
              );
              return;
            }
            console.log(`[social0-cron] ${job} ok`, res.status);
          })
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`[social0-cron] ${job} error`, msg);
          }),
      );
    }
  },
} satisfies ExportedHandler<Env>;
