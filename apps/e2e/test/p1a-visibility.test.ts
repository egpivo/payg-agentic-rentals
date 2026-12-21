// Task 011 Phase 1A (Gates V1–V4), CI: the four read-only MCP tools through the real MCP binary on
// the real local topology — normal, timeout, offline, PAYMENT_PENDING, refund, other home/provider,
// history after release — with zero payment-side effects around every read batch. Same code as
// `npm run demo:visibility`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { runVisibility } from "../src/visibility.ts";

const base = mkdtempSync(join(tmpdir(), "payg-p1a-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

describe("Task 011 Phase 1A: rental visibility on the multi-process topology", () => {
  test("V1–V4: real MCP read tools, failure visibility, authorization, zero side effects", { timeout: 110_000 }, async () => {
    const r = await runVisibility({ baseDir: base, label: "ci" });
    const gates = (r.transcript as { gates: Record<string, string> }).gates;
    assert.ok(Object.keys(gates).length >= 9, JSON.stringify(gates));
    for (const [k, v] of Object.entries(gates)) assert.equal(v, "PASS", k);
  });
});
