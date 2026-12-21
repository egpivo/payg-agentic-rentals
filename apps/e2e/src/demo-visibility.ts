// `npm run demo:visibility` (Task 011 Phase 1A, Gates V1–V4): one run of the visibility scenario on
// the real local topology; writes the transcript (real MCP tool outputs) to
// docs/demo/p1a-visibility-run.json (DEMO_OUT_DIR overrides the directory).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./topology.ts";
import { runVisibility } from "./visibility.ts";

const outDir = process.env.DEMO_OUT_DIR ?? join(ROOT, "docs/demo");
mkdirSync(outDir, { recursive: true });
const file = join(outDir, "p1a-visibility-run.json");
try {
  const r = await runVisibility({ label: "p1a-visibility-run" });
  writeFileSync(file, `${r.serialized}\n`);
  process.stdout.write(`${JSON.stringify({ event: "demo_visibility.pass", transcript: file, gates: (r.transcript as any).gates })}\n`);
} catch (e) {
  process.stderr.write(`${JSON.stringify({ event: "demo_visibility.fail", error: (e as Error).message, stack: (e as Error).stack })}\n`);
  process.exit(1);
}
