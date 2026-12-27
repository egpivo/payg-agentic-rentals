// Task 015 CF-6a: persistent MOCK runtime drill, phases R2, R6, R7 (see src/cf6/recovery-check.ts). Loopback, MOCK only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runRecoveryCheck } from "../src/cf6/recovery-check.ts";

test("CF-6a R6-R7: kill -9 of payg:serve (children stop, restart keeps the rental) and of one child (runtime exits 1)", {
  timeout: 110_000,
}, async () => {
  const r = await runRecoveryCheck({ phases: ["R2", "R6", "R7"] });
  assert.equal(Object.keys(r.gates).length, 3);
  assert.ok(Object.values(r.gates).every((g) => g === "PASS"));
  assert.deepEqual(r.evidence.leftListeners, [], "nothing left listening");
});
