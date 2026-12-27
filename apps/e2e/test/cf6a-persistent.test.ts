// Task 015 CF-6a: persistent MOCK runtime — restart and recovery with real processes (loopback, MOCK only).
// The drill (src/cf6/recovery-check.ts) is split over cf6a-persistent / cf6a-recovery / cf6a-supervisor
// so each file stays inside the suite's per-file time budget.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { startMockFacilitator } from "../../rental-mcp/src/runtime/mock-facilitator.ts";
import { runRecoveryCheck } from "../src/cf6/recovery-check.ts";
import { NODE_ARGS, ROOT } from "../src/topology.ts";

const base = mkdtempSync(join(tmpdir(), "payg-cf6a-persist-"));
after(() => rmSync(base, { recursive: true, force: true }));

test("CF-6a: the mock facilitator rebuilds its MOCK ledger from its evidence file (torn line skipped)", async () => {
  const ev = join(base, "facilitator-evidence.jsonl");
  const s = (txId: string, seq: number) => ({
    txId,
    payer: "P",
    receiver: "R",
    assetId: "10458941",
    amount: "1",
    seq,
    confirmedRound: 1000 + seq,
    roundTime: 1,
  });
  writeFileSync(
    ev,
    [
      { kind: "verify", txId: "A", isValid: true },
      { kind: "settle", txId: "A", success: true, settlement: s("A", 1) },
      { kind: "settle", txId: "A", success: true, replay: true, settlement: s("A", 1) },
      { kind: "settle", txId: null, success: false, reason: "bad" },
      { kind: "settle", txId: "B", success: true, settlement: s("B", 2) },
    ]
      .map((x) => JSON.stringify(x))
      .join("\n") + "\n",
  );
  appendFileSync(ev, '{"kind":"settle","txId":"C","succ'); // crash during append
  const f = await startMockFacilitator({ port: 0, evidenceFile: ev, restoreFromEvidence: true });
  try {
    assert.deepEqual(f.restored, { settlements: 2, skippedLines: 1 });
    assert.deepEqual([...f.ledger.keys()], ["A", "B"]);
    const r = (await (await fetch(`${f.url}/v2/transactions?txid=B`)).json()) as any;
    assert.equal(r.transactions[0].id, "B");
    assert.equal(r.transactions[0]["confirmed-round"], 1002);
  } finally {
    await f.close();
  }
  // Without the option nothing is restored (payg:up and the gates are unchanged).
  const g = await startMockFacilitator({ port: 0, evidenceFile: ev });
  try {
    assert.equal(g.ledger.size, 0);
  } finally {
    await g.close();
  }
});

test("CF-6a: payg:reset refuses a directory that is not a PAYG runtime directory", () => {
  const reset = (runtimeDir: string, args = ["--confirm-reset-mock-demo"]) => {
    const r = spawnSync(process.execPath, [...NODE_ARGS, join(ROOT, "apps/e2e/src/cf6/reset-main.ts"), ...args], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? "", HOME: join(base, "home"), PAYG_RUNTIME_DIR: runtimeDir },
      encoding: "utf8",
      timeout: 60_000,
    });
    return { status: r.status, out: JSON.parse(r.stdout.trim().split("\n").pop() as string) };
  };
  const unmarked = join(base, "unmarked");
  mkdirSync(join(unmarked, "state"), { recursive: true, mode: 0o700 });
  const r1 = reset(unmarked);
  assert.equal(r1.status, 3);
  assert.equal(r1.out.refusals[0].code, "CF6_DATA_DIR_UNSAFE");
  const link = join(base, "link");
  symlinkSync(unmarked, link);
  assert.equal(reset(link).out.refusals[0].code, "CF6_DATA_DIR_UNSAFE");
  assert.equal(reset(join(ROOT, "config")).out.refusals[0].code, "CF6_DATA_DIR_UNSAFE");
  assert.equal(reset(unmarked, ["--purge"]).out.refusals[0].code, "CF6_RESET_NOT_CONFIRMED");
  assert.equal(reset(unmarked, ["--confirm-reset-mock-demo", "--force"]).out.refusals[0].code, "CF6_RESET_USAGE");
});

test("CF-6a R1-R5, R10: start, MCP rental, dashboard GET-only + emulated ingress, SIGTERM stop, restart keeps state, hung dashboard", {
  timeout: 110_000,
}, async () => {
  const r = await runRecoveryCheck({ phases: ["R1", "R2", "R3", "R4", "R5", "R10"] });
  assert.equal(Object.keys(r.gates).length, 6);
  assert.ok(Object.values(r.gates).every((g) => g === "PASS"));
  assert.deepEqual(r.evidence.leftListeners, [], "nothing left listening");
});
