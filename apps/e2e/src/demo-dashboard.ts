// `npm run demo:dashboard` (Task 011 Phase 1B, Gates B1–B6): one run of the dashboard check against
// the real local topology; screenshots and the transcript go to docs/demo/dashboard/
// (DEMO_OUT_DIR overrides). Requires the Playwright Chromium (`npx playwright install chromium`).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDashboardCheck } from "./dashboard-check.ts";
import { ROOT } from "./topology.ts";

const outDir = process.env.DEMO_OUT_DIR ?? join(ROOT, "docs/demo/dashboard");
mkdirSync(outDir, { recursive: true });
try {
  const r = await runDashboardCheck({ label: "p1b-dashboard-run", screenshotsDir: outDir });
  writeFileSync(join(outDir, "p1b-dashboard-run.json"), `${r.serialized}\n`);
  process.stdout.write(`${JSON.stringify({ event: "demo_dashboard.pass", outDir, gates: r.transcript.gates })}\n`);
} catch (e) {
  process.stderr.write(`${JSON.stringify({ event: "demo_dashboard.fail", error: (e as Error).message, stack: (e as Error).stack })}\n`);
  process.exit(1);
}
