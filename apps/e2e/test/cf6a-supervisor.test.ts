// Task 015 CF-6a: persistent MOCK runtime drill, phases R8, R9 (see src/cf6/recovery-check.ts). Loopback, MOCK only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runRecoveryCheck } from "../src/cf6/recovery-check.ts";

test("CF-6a R8-R9: WSL supervisor restarts after kill -9 and stops on SIGTERM; safe demo reset (archive, fresh demo, purge)", {
  timeout: 110_000,
}, async () => {
  const r = await runRecoveryCheck({ phases: ["R8", "R9"] });
  assert.equal(Object.keys(r.gates).length, 2);
  assert.ok(Object.values(r.gates).every((g) => g === "PASS"));
  assert.deepEqual(r.evidence.leftListeners, [], "nothing left listening");
});
