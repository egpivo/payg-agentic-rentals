// Real child-process restart recovery for payments (Task 005.3). Mocks only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { deferred } from "../../rental-server/test/helpers.ts";
import { ephemeralTestSeed } from "../src/payments/index.ts";
import { ROOT, tempHome } from "./helpers.ts";

// Task 005.4.1: one ephemeral test key per run, inherited by every worker through the environment
// (never written to disk), so all processes of this run sign as the same test payer.
ephemeralTestSeed();

const worker = join(ROOT, "apps/rental-mcp/test/fixtures/payment-worker.ts");

function run(mode: string, home: string, opts: { killOn?: string; onSigning?: (c: ReturnType<typeof spawn>) => void } = {}) {
  const ledger = join(home, "..", "ledger.json");
  const signLog = join(home, "..", "signs.log");
  return new Promise<{ code: number | null; signal: string | null; out: string }>((res) => {
    const c = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", "--import", "tsx", worker, mode, home, ledger, signLog], {
      cwd: ROOT,
    });
    let out = "";
    c.stdout.on("data", (d) => {
      out += d;
      if (opts.killOn && out.startsWith(opts.killOn)) c.kill("SIGKILL"); // crash mid-submission / mid-signing
      if (opts.onSigning && out.startsWith("SIGNING\n")) {
        const cb = opts.onSigning;
        opts.onSigning = undefined;
        cb(c);
      }
    });
    c.on("exit", (code, signal) => res({ code, signal, out }));
  });
}
const files = (home: string) => ({
  journal: () => JSON.parse(readFileSync(join(home, "payments.json"), "utf8")),
  produced: () =>
    existsSync(join(home, "..", "signs.log.produced"))
      ? readFileSync(join(home, "..", "signs.log.produced"), "utf8")
          .trim()
          .split("\n")
      : [],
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

  test("two OS processes race to sign the same paymentId: exactly one claims and signs", async () => {
    const home = tempHome();
    const f = files(home);
    let winner: ReturnType<typeof spawn> | null = null;
    const signing = deferred<void>();
    const onSigning = (c: ReturnType<typeof spawn>) => {
      winner ??= c;
      signing.resolve();
    };
    const a = run("pay-gated", home, { onSigning });
    const b = run("pay-gated", home, { onSigning });
    await signing.promise; // one process holds the claim and is blocked inside the backend
    const loser = await Promise.race([a, b]); // the other must finish WITHOUT signing
    assert.equal(JSON.parse(loser.out.replace(/^SIGNING\n/, "")).code, "SIGNING_IN_PROGRESS");
    assert.equal(f.journal().payments[0].state, "authorized");
    assert.ok(f.journal().payments[0].signingClaim);
    (winner as unknown as ReturnType<typeof spawn>).stdin?.end("go\n"); // release the barrier
    const done = await Promise.all([a, b]);
    const outs = done.map((r) => r.out.replace(/^SIGNING\n/, ""));
    assert.ok(
      outs.some((o) => JSON.parse(o).state === "confirmed"),
      outs.join(" | "),
    );
    assert.equal(f.signs().length, 1, "only the claim owner invoked the backend");
    assert.equal(f.journal().payments[0].signingClaim, null);
    assert.equal(f.ledger().length, 1);
  });

  test("process killed while signing → claim is never taken over; owner resolution required; never re-signed", async () => {
    const home = tempHome();
    const f = files(home);
    const killed = await run("pay-gated", home, { killOn: "SIGNING" });
    assert.equal(killed.signal, "SIGKILL");
    const rec = f.journal().payments[0];
    assert.equal(rec.state, "authorized");
    assert.ok(rec.signingClaim, "the durable claim survives the crash");

    const retry = await run("pay-timeout", home);
    assert.equal(JSON.parse(retry.out).code, "SIGNING_CLAIM_UNRESOLVED");
    const rec2 = await run("recover", home);
    assert.deepEqual(JSON.parse(rec2.out), [], "recovery does not touch unsigned claims");
    assert.equal(f.signs().length, 1, "no second signing attempt");

    const resolved = await run("resolve", home);
    assert.equal(JSON.parse(resolved.out).state, "rejected");
    assert.equal(f.journal().payments[0].outcome.code, "SIGNING_ABANDONED");
    const after = await run("pay-timeout", home);
    assert.equal(JSON.parse(after.out).state, "rejected", "the same paymentId is never re-signed");
    assert.equal(f.signs().length, 1);
    assert.deepEqual(f.ledger(), []);
  });

  test("process terminates AFTER backend invocation → claim survives; other processes cannot acquire it; owner resolution required", async () => {
    const home = tempHome();
    const f = files(home);
    const killed = await run("pay-signed-crash", home, { killOn: "SIGNED" });
    assert.equal(killed.signal, "SIGKILL");
    assert.equal(f.journal().payments[0].state, "authorized");
    assert.ok(f.journal().payments[0].signingClaim);
    const [p1, p2] = await Promise.all([run("pay-timeout", home), run("pay-timeout", home)]);
    for (const p of [p1, p2]) assert.equal(JSON.parse(p.out).code, "SIGNING_CLAIM_UNRESOLVED");
    assert.equal(f.signs().length, 1, "no other process invoked the backend");
    assert.equal(JSON.parse((await run("resolve", home)).out).reason, "SIGNING_ABANDONED");
    assert.equal(JSON.parse((await run("pay-timeout", home)).out).state, "rejected");
    assert.equal(f.signs().length, 1);
    assert.deepEqual(f.ledger(), []);
  });

  test("ambiguous outcome in one process (response lost after signing) → a later process cannot sign", async () => {
    const home = tempHome();
    const f = files(home);
    const a = await run("pay-ambiguous", home);
    assert.equal(JSON.parse(a.out).code, "SIGNING_OUTCOME_UNKNOWN");
    assert.equal(f.journal().payments[0].signingClaim.status, "outcome_unknown");
    const b = await run("pay-timeout", home);
    assert.equal(JSON.parse(b.out).code, "SIGNING_CLAIM_UNRESOLVED");
    assert.equal(f.signs().length, 1);
    assert.deepEqual(f.ledger(), []);
  });

  test("owner resolution races: refused while the claim holder is alive; after it dies only with confirmation; one resolver wins; then a fresh authorization signs once", async () => {
    const home = tempHome();
    const f = files(home);
    // Process A takes the claim and blocks inside the backend (deterministic stdin barrier).
    const holding = deferred<ReturnType<typeof spawn>>();
    const a = run("pay-gated", home, { onSigning: (c) => holding.resolve(c) });
    const procA = await holding.promise;
    assert.ok(f.journal().payments[0].signingClaim);

    // Process B tries to resolve while A is alive → refused, claim untouched.
    assert.equal(JSON.parse((await run("resolve-reauth", home)).out).code, "CLAIM_OWNER_ALIVE");
    assert.equal(JSON.parse((await run("resolve", home)).out).code, "CLAIM_OWNER_ALIVE");
    assert.ok(f.journal().payments[0].signingClaim);

    procA.kill("SIGKILL");
    assert.equal((await a).signal, "SIGKILL");
    assert.deepEqual(f.produced(), [], "A died before producing a signature");

    // A third process cannot sign before resolution.
    assert.equal(JSON.parse((await run("pay-timeout", home)).out).code, "SIGNING_CLAIM_UNRESOLVED");
    assert.equal(JSON.parse((await run("recover", home)).out).length, 0);
    // B without confirmation → refused.
    assert.equal(JSON.parse((await run("resolve-noack", home)).out).code, "RESOLUTION_NOT_CONFIRMED");
    assert.ok(f.journal().payments[0].signingClaim);

    // Two concurrent resolvers with confirmation: exactly one wins.
    const both = await Promise.all([run("resolve-reauth", home), run("resolve-reauth", home)]);
    const outs = both.map((r) => JSON.parse(r.out));
    assert.equal(outs.filter((o) => o.state === "authorized").length, 1, JSON.stringify(outs));
    assert.equal(outs.filter((o) => o.code === "NO_UNRESOLVED_CLAIM").length, 1, JSON.stringify(outs));
    const resolved = f.journal().payments[0];
    assert.equal(resolved.signingClaim, null);
    assert.equal(resolved.authorization, null, "the old authorization is void");
    assert.match(resolved.history.at(-1).note, /owner resolution \(reauthorize\) of claim [0-9a-f-]+: signer-audit:0002/);
    assert.equal(resolved.claimResolutions.length, 1, "exactly one resolution recorded");
    assert.equal(resolved.claimResolutions[0].signerVerdict, "no_signature", "A died before producing: verified by the signer audit");
    assert.equal(resolved.claimResolutions[0].claim.status, "signing");

    // Third process: fresh authorization + new claim → signs exactly once.
    const c = JSON.parse((await run("pay-timeout", home)).out);
    assert.equal(c.code, "PAYMENT_UNKNOWN"); // pay-timeout's submitter times out before the network
    const after = f.journal().payments[0];
    assert.equal(after.state, "unknown");
    assert.ok(after.authorization?.decidedAt, "a fresh authorization was issued");
    assert.equal(f.produced().length, 1, "exactly one signature ever produced");
    assert.equal(JSON.parse((await run("recover", home)).out)[0].state, "confirmed");
    assert.equal(f.produced().length, 1);
    assert.deepEqual(f.ledger(), [after.signature.txId]);
  });
});
