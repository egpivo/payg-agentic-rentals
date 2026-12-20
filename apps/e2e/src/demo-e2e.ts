// `npm run demo:e2e` (Task 010.2, Gate D2): one full run — demo topology up, storyline, drills
// A/B/C, network report, clean teardown — and a reproducible transcript in docs/demo/.
//   DEMO_RUN=<n>          transcript name docs/demo/d2-run-<n>.json (default: next free number)
//   DEMO_OUT_DIR=<dir>    output directory (default docs/demo)
// The transcript has no access tokens, renterKeys, signed bytes, keys or secrets (checked against
// the real values of the run, and by apps/e2e/test/d2-artifacts.test.ts).
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runE2E } from "./run.ts";
import { scanArtifact } from "./secret-scan.ts";
import { ROOT } from "./topology.ts";

const outDir = process.env.DEMO_OUT_DIR ?? join(ROOT, "docs/demo");
mkdirSync(outDir, { recursive: true });
const next = () => {
  const ns = readdirSync(outDir)
    .map((f) => /^d2-run-(\d+)\.json$/.exec(f)?.[1])
    .filter(Boolean)
    .map(Number);
  return ns.length ? Math.max(...ns) + 1 : 1;
};
const n = process.env.DEMO_RUN ?? String(next());
const file = join(outDir, `d2-run-${n}.json`);
if (existsSync(file)) {
  process.stderr.write(`${file} exists; choose another DEMO_RUN\n`);
  process.exit(2);
}
try {
  const r = await runE2E({ label: `d2-run-${n}` });
  const findings = scanArtifact(r.serialized);
  if (findings.length) throw new Error(`secret scan failed: ${findings.join("; ")}`);
  writeFileSync(file, `${r.serialized}\n`);
  process.stdout.write(`${JSON.stringify({ event: "demo_e2e.pass", transcript: file, gates: (r.transcript as any).gates })}\n`);
} catch (e) {
  process.stderr.write(`${JSON.stringify({ event: "demo_e2e.fail", error: (e as Error).message, stack: (e as Error).stack })}\n`);
  process.exit(1);
}
