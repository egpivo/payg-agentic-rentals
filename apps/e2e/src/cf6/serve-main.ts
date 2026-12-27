// `npm run payg:serve` (Task 015 CF-6a): the persistent MOCK runtime for the Demo/Staging host.
//
// 1. Resolves the runtime plan (plan.ts) from PAYG_RUNTIME_DIR (+ optional PAYG_RUNTIME_CONFIG).
// 2. Runs the MOCK preflight (preflight.ts). Any refusal → NOTHING is started: exit 3 (safety refusal,
//    never retry) or 75 (only transient: a port still in use / a runtime still running).
// 3. Starts the runtime (serve.ts), prints {"event":"payg.ready","mode":"MOCK",...}.
// SIGTERM / SIGINT / SIGHUP: stop every process (state is kept), exit 0.
// A child dies on its own, or the dashboard fails 3 consecutive MOCK health checks (hung): stop
// everything, exit 1 (the supervisor restarts the whole runtime).
// Start failure: exit 1; the post-check sees a non-MOCK dashboard: exit 5.

import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { emit, planFromEnv } from "./cli.ts";
import { preflight, refusalExitCode } from "./preflight.ts";
import { type Persistent, ServeError, startPersistent } from "./serve.ts";

const plan = planFromEnv("payg.preflight");
const report = await preflight(plan);
emit("payg.preflight", { ...report });
if (!report.ok) process.exit(refusalExitCode(report));

const serveLog = (event: string, fields: Record<string, unknown> = {}) => {
  emit(event, fields);
  try {
    appendFileSync(join(plan.logsDir, "serve.log"), `${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`, {
      mode: 0o600,
    });
  } catch {
    /* logs dir not created yet */
  }
};

// Liveness self-check interval (default 20 s; PAYG_SERVE_HEALTH_MS 1000..600000, used by the drills).
const healthRaw = Number(process.env.PAYG_SERVE_HEALTH_MS ?? "20000");
const healthMs = Number.isInteger(healthRaw) && healthRaw >= 1_000 && healthRaw <= 600_000 ? healthRaw : 20_000;

let rt: Persistent | undefined;
let exiting = false;
const exit = async (code: number, why: Record<string, unknown>) => {
  if (exiting) return;
  exiting = true;
  serveLog("payg.stopping", why);
  await rt?.stop();
  serveLog("payg.stopped", { code });
  process.exit(code);
};
let pendingSignal: string | undefined;
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
  process.once(s, () => {
    if (!rt) pendingSignal ??= s;
    else void exit(0, { signal: s });
  });

try {
  rt = await startPersistent(plan, {
    log: (l) => serveLog("payg.start", { step: l }),
    onChildExit: (role, pid) =>
      void exit(1, { reason: role === "dashboard:unhealthy" ? "dashboard_unhealthy" : "child_exited", role, pid }),
    healthEveryMs: healthMs,
  });
} catch (e) {
  const code = e instanceof ServeError ? e.code : "START_FAILED";
  serveLog("payg.start_failed", { code, message: (e as Error).message.split("\n")[0] });
  process.exit(code === "CF6_MODE_NOT_MOCK" ? 5 : 1);
}
if (pendingSignal) await exit(0, { signal: pendingSignal });
serveLog("payg.ready", {
  mode: "MOCK",
  persistent: true,
  config: report.config,
  runtimeDir: plan.runtimeDir,
  dashboard: rt.dashboardUrl,
  profiles: rt.profileFiles,
  pids: rt.pids(),
});
