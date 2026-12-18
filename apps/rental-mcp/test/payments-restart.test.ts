// Real child-process restart recovery for payments (Task 005.3). Mocks only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ROOT, tempHome } from "./helpers.ts";

const worker = join(ROOT, "apps/rental-mcp/test/fixtures/payment-worker.ts");

function run(mode: string, home: string, opts: { killOn?: string } = {}) {
  const ledger = join(home, "..", "ledger.json");
  const signLog = join(home, "..", "signs.log");
  return new Promise<{ code: number | null; signal: string | null; out: string }>((res) => {
    const c = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", "--import", "tsx", worker, mode, home, ledger, signLog], {
      cwd: ROOT,
    });
    let out = "";
    c.stdout.on("data", (d) => {
      out += d;
      if (opts.killOn && out.includes(opts.killOn)) c.kill("SIGKILL"); // crash mid-submission
    });
    c.on("exit", (code, signal) => res({ code, signal, out }));
  });
}
const files = (home: string) => ({
  journal: () => JSON.parse(readFileSync(join(home, "payments.json"), "utf8")),
  signs: () =>
    existsSync(join(home, "..", "signs.log"))
      ? readFileSync(join(home, "..", "signs.log"), "utf8")
          .trim()
          .split("\n")
      : [],
  ledger: () => (existsSync(join(home, "..", "ledger.json")) ? JSON.parse(readFileSync(join(home, "..", "ledger.json"), "utf8")) : []),
});

describe("payment recovery across real process restarts", () => {
  test("process killed mid-submission → restart → recovered by txId; two concurrent recoveries; one signature", async () => {
    const home = tempHome();
    const f = files(home);
    const crashed = await run("pay-crash", home, { killOn: "SUBMITTED" });
    assert.equal(crashed.signal, "SIGKILL");
    const rec = f.journal().payments[0];
    assert.equal(rec.state, "submitted");
    assert.ok(rec.signature.txId);

    // duplicate recovery attempts from two new processes at once
    const [r1, r2] = await Promise.all([run("recover", home), run("recover", home)]);
    for (const r of [r1, r2]) {
      assert.equal(r.code, 0);
      const out = JSON.parse(r.out);
      assert.ok(Array.isArray(out), r.out);
    }
    assert.equal(f.journal().payments[0].state, "confirmed");
    assert.equal(f.signs().length, 1, "signed exactly once across all processes");
    assert.deepEqual(f.ledger(), [rec.signature.txId], "exactly one transaction exists");
  });

  test("response lost, process exits with an unknown payment → restart → confirmed by lookup, not resubmitted", async () => {
    const home = tempHome();
    const f = files(home);
    const lost = await run("pay-lost", home);
    assert.equal(JSON.parse(lost.out).code, "PAYMENT_UNKNOWN");
    assert.equal(f.journal().payments[0].state, "unknown");
    const rec = await run("recover", home);
    assert.deepEqual(
      JSON.parse(rec.out).map((s: { state: string }) => s.state),
      ["confirmed"],
    );
    const j = f.journal().payments[0];
    assert.equal(j.submission.attempts, 1, "no second submission after a successful lookup");
    assert.equal(f.signs().length, 1);
    assert.equal(f.ledger().length, 1);
  });

  test("timeout before reaching the network → restart → the SAME signed bytes are resubmitted", async () => {
    const home = tempHome();
    const f = files(home);
    await run("pay-timeout", home);
    const before = f.journal().payments[0];
    assert.equal(before.state, "unknown");
    assert.deepEqual(f.ledger(), []);
    await run("recover", home);
    const after = f.journal().payments[0];
    assert.equal(after.state, "confirmed");
    assert.equal(after.signature.signedTxnB64, before.signature.signedTxnB64);
    assert.deepEqual(f.ledger(), [before.signature.txId]);
    assert.equal(f.signs().length, 1);
    // a later pay() for the same paymentId in yet another process is a no-op
    await run("pay-timeout", home);
    assert.equal(f.signs().length, 1);
    assert.equal(f.journal().payments[0].state, "confirmed");
  });
});
