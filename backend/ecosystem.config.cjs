// PM2 process declaration for the API VM. The deploy workflow
// (.github/workflows/deploy-backend.yml) runs `pm2 startOrReload` on this file.
//
// kill_timeout is the point of this file. PM2 sends SIGINT on reload, then
// SIGKILL once kill_timeout passes (PM2's default is 1.6 s). The API waits up
// to SHUTDOWN_DEADLINE_MS (135 s, server/src/lib/graceful-shutdown.ts) for the
// X/TikTok/Bluesky publishes it runs in-process. A shorter kill_timeout kills
// them mid-upload, and a Retry can then post the same tweet twice.
// server/src/tests/pm2-kill-timeout.test.ts keeps the two numbers in step.
//
// The background worker's shutdown waits for active BullMQ jobs (a
// publish-scheduled scan, a repost run), so it gets the same budget.
//
// The API runs as two fork-mode copies, social0-api (:3001) and social0-api-b
// (:3002), both in nginx's `social0_api` upstream. The deploy restarts them one
// at a time and nginx sends requests to whichever is up, so deploys don't take
// the API offline. (PM2 cluster mode was tried 2026-12-04: its instances came up
// "online" without serving, because its loader doesn't run this ESM + tsx entry.)
//
// X/TikTok/Bluesky publishes run in social0-publisher (src/publisher.ts) from a
// Redis queue, so API restarts no longer cut them off; the API only falls back
// to running them itself while the publisher is down.

const path = require("node:path");

/** Must stay above SHUTDOWN_DEADLINE_MS in server/src/lib/graceful-shutdown.ts. */
const KILL_TIMEOUT_MS = 150_000;

/** One API copy. PORT here beats the .env value (dotenv doesn't override). */
const api = (name, port) => ({
  name,
  cwd: path.join(__dirname, "server"),
  // Run the source through tsx, like `npm start`: the tsc output keeps
  // directory imports (e.g. ./db), which plain Node ESM refuses to load.
  script: "src/index.ts",
  interpreter: "node",
  node_args: ["--import", "tsx"],
  exec_mode: "fork",
  instances: 1,
  wait_ready: true,
  listen_timeout: 60_000,
  kill_timeout: KILL_TIMEOUT_MS,
  env: { PORT: String(port) },
});

module.exports = {
  apps: [
    api("social0-api", 3001),
    api("social0-api-b", 3002),
    {
      name: "social0-publisher",
      cwd: path.join(__dirname, "server"),
      script: "src/publisher.ts",
      interpreter: "node",
      node_args: ["--import", "tsx"],
      exec_mode: "fork",
      instances: 1,
      wait_ready: true,
      listen_timeout: 60_000,
      kill_timeout: KILL_TIMEOUT_MS,
    },
    {
      name: "social0-worker",
      cwd: path.join(__dirname, "background-worker"),
      script: "dist/main.js",
      exec_mode: "fork",
      instances: 1,
      kill_timeout: KILL_TIMEOUT_MS,
    },
  ],
};

