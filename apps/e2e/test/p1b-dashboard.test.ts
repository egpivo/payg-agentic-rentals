// Task 011 Phase 1B / Task 014 (Gates D1–D7), CI: the Rental Operations Console against the real
// topology with a real headless browser. Same code as `npm run demo:dashboard`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { runDashboardCheck } from "../src/dashboard-check.ts";

const base = mkdtempSync(join(tmpdir(), "payg-p1b-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

describe("Task 011 Phase 1B: local dashboard on the multi-process topology", () => {
  test("D1–D7: data integrity, composition, failures, payment honesty, zero side effects, security, visual", {
    timeout: 180_000,
  }, async () => {
    const r = await runDashboardCheck({ baseDir: base, label: "ci" });
    const gates = r.transcript.gates as Record<string, string>;
    assert.equal(Object.keys(gates).length, 7, JSON.stringify(gates));
    for (const [k, v] of Object.entries(gates)) assert.equal(v, "PASS", k);
  });
});
