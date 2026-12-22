// `npm run payg:up` (Task 011 Phase 1C): start PAYG locally for an AI agent and the dashboard.
// MOCK payments only; every process listens on 127.0.0.1 only. Ctrl+C stops everything and removes
// the profiles, so a stopped PAYG is never mistaken for a running one.
//   PAYG_DASHBOARD_PORT  dashboard port (default 8790)

import { type Payg, startPayg } from "./payg.ts";
import { ROOT } from "./topology.ts";

let p: Payg | undefined;
let pending: string | undefined;
let stopping = false;
const shutdown = async (signal: string) => {
  if (!p) {
    pending ??= signal;
    return;
  }
  if (stopping) return;
  stopping = true;
  process.stdout.write(`\nStopping PAYG (${signal})…\n`);
  await p.stop();
  process.stdout.write(`${JSON.stringify({ event: "payg.stopped" })}\n`);
  process.exit(0);
};
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

const portRaw = process.env.PAYG_DASHBOARD_PORT?.trim();
const dashboardPort = portRaw ? Number(portRaw) : 8790;
if (!Number.isInteger(dashboardPort) || dashboardPort < 0 || dashboardPort > 65535) {
  process.stderr.write("PAYG_DASHBOARD_PORT must be 0–65535\n");
  process.exit(2);
}
process.stdout.write("Starting PAYG (MOCK)…\n");
try {
  p = await startPayg({ dashboardPort, log: (l) => process.stdout.write(`  · ${l}\n`) });
} catch (e) {
  process.stderr.write(`PAYG did not start: ${(e as Error).message}\n`);
  process.exit(1);
}
if (pending) await shutdown(pending);

const line = "─".repeat(72);
process.stdout.write(
  [
    "",
    line,
    "  PAYG Agentic Rentals is running — MOCK MODE",
    "  Payments are SIMULATED. No blockchain, no real funds, no real transactions.",
    line,
    `  Dashboard   ${p.dashboard.url}`,
    "  Profiles    demo      full rental lifecycle (MOCK)   ← default",
    "              readonly  inspect only (set PAYG_PROFILE=readonly)",
    "",
    "  Claude Code (once):",
    `    claude plugin marketplace add ${ROOT}`,
    "    claude plugin install payg-rentals@payg-local",
    "  Codex (once):",
    `    codex plugin marketplace add ${ROOT}`,
    "    codex plugin add payg-rentals@payg-local",
    "",
    "  Then ask your agent, for example:",
    '    "What can I rent?"   "Rent the media campaign for 3 minutes."',
    '    "What is inside my rental?"   "Have I paid, and is it confirmed?"',
    '    "Which services are affected if the livestream provider goes down?"',
    '    "I\'m done, release it and check everything was released."',
    "",
    "  Press Ctrl+C to stop PAYG.",
    line,
    "",
  ].join("\n"),
);
process.stdout.write(
  `${JSON.stringify({
    event: "payg.ready",
    mode: "MOCK",
    dashboard: p.dashboard.url,
    profiles: Object.fromEntries(Object.entries(p.profileFiles)),
  })}\n`,
);
