// Task 005.3: payment authorization & signing foundation. Mocks only.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { deferred } from "../../rental-server/test/helpers.ts";
import {
  buildIntent,
  DefinitiveSigningFailure,
  evaluatePolicy,
  FilePolicySource,
  GuardedSigner,
  IntentError,
  intentHash,
  MockSigningBackend,
  PaymentAuthority,
  PaymentError,
  PaymentJournal,
  policyHash,
  SignerError,
  StaticPolicySource,
  TRANSITIONS,
} from "../src/payments/index.ts";
import type { ReservationRecord } from "../src/secrets-store.ts";
import { tempHome } from "./helpers.ts";
import {
  ASA,
  HookedPolicySource,
  intent,
  MockSubmitter,
  makeCoordinator,
  NETWORK,
  NOW,
  OTHER,
  PAYER,
  PROVIDER,
  policy,
  RECIPIENT,
} from "./payment-fixtures.ts";

const payErr = (code: string) => (e: unknown) => e instanceof PaymentError && e.code === code;
const journalOf = (home: string) => JSON.parse(readFileSync(join(home, "payments.json"), "utf8"));
const timeout = () => {
  const e = new Error("timed out");
  e.name = "TimeoutError";
  return e;
};

describe("payment intent", () => {
  const reservation = (over: Partial<ReservationRecord["result"] & object> = {}): ReservationRecord => ({
    requestId: "req-000000001",
    providerUrl: PROVIDER,
    agentRef: "mcp-x",
    idempotencyKey: "res-x",
    renterKey: "k".repeat(43),
    request: { resourceId: "dev-scope-01", durationSec: 300, payer: PAYER },
    status: "reserved",
    result: {
      rentalId: "rnt_test",
      state: "HELD",
      amount: "50000",
      payTo: RECIPIENT,
      asset: { network: NETWORK, asaId: ASA, decimals: 6 },
      holdUntil: NOW + 90,
      ...over,
    },
    lastError: null,
    createdAt: "t",
    updatedAt: "t",
  });
  const quote = {
    providerUrl: PROVIDER,
    rentalId: "rnt_test",
    network: NETWORK,
    payTo: RECIPIENT,
    asaId: ASA,
    amount: "50000",
    expiresAt: NOW + 60,
  };
  const build = (q: object = {}, r = reservation()) =>
    buildIntent({ paymentId: "pay-000000001", reservation: r, quote: { ...quote, ...q }, expectedNetwork: NETWORK, nowSec: NOW });

  test("is bound to the reservation and the provider quote; expiry = min(quote, hold)", () => {
    const i = build();
    assert.deepEqual(
      [i.amount, i.recipient, i.payer, i.asset.asaId, i.network, i.providerUrl, i.expiresAt],
      ["50000", RECIPIENT, PAYER, ASA, NETWORK, PROVIDER, NOW + 60],
    );
    assert.equal(build({ expiresAt: NOW + 500 }).expiresAt, NOW + 90);
  });

  const cases: [string, object, string][] = [
    ["mismatched provider", { providerUrl: "https://other.example.com" }, "INTENT_PROVIDER_MISMATCH"],
    ["mismatched network", { network: "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k" }, "INTENT_NETWORK_MISMATCH"],
    ["changed recipient", { payTo: OTHER }, "INTENT_RECIPIENT_MISMATCH"],
    ["changed asset", { asaId: "31566704" }, "INTENT_ASSET_MISMATCH"],
    ["changed amount", { amount: "50001" }, "INTENT_AMOUNT_MISMATCH"],
    ["other rental", { rentalId: "rnt_other" }, "INTENT_RENTAL_MISMATCH"],
    ["expired quote", { expiresAt: NOW }, "INTENT_EXPIRED"],
  ];
  for (const [name, q, code] of cases) {
    test(`rejects ${name}`, () => {
      assert.throws(
        () => build(q),
        (e: unknown) => e instanceof IntentError && e.code === code,
      );
    });
  }

  test("amounts are canonical integer base units only", () => {
    for (const amount of ["0", "-1", "1.5", "1e6", "050000", " 1", ""]) {
      assert.throws(
        () => build({ amount }, reservation({ amount })),
        (e: unknown) => e instanceof IntentError,
        amount,
      );
    }
  });

  test("mismatched payer (intent not for this wallet) is refused by the coordinator", async () => {
    const { coordinator, submitter } = makeCoordinator({ home: tempHome() });
    await assert.rejects(coordinator.pay(intent({ payer: OTHER })), payErr("INTENT_PAYER_MISMATCH"));
    assert.equal((submitter as MockSubmitter).submits.length, 0);
  });
});

describe("spending policy (deny by default, integer arithmetic)", () => {
  test("no policy denies everything", async () => {
    assert.deepEqual(evaluatePolicy(null, intent(), { session: 0n, day: 0n }), { allowed: false, violations: ["POLICY_MISSING"] });
    const home = tempHome();
    const { coordinator, backend, submitter } = makeCoordinator({ home, policySource: new StaticPolicySource(null) });
    await assert.rejects(coordinator.pay(intent()), payErr("POLICY_DENIED"));
    assert.equal((backend as MockSigningBackend).calls.length, 0);
    assert.equal((submitter as MockSubmitter).submits.length, 0);
    assert.equal(journalOf(home).payments[0].state, "rejected");
    // file source: a missing policy file is also "no policy"
    assert.equal(await new FilePolicySource(tempHome()).load(), null);
  });

  test("empty allow-lists allow nothing", () => {
    const p = policy({ allowedProviders: [], allowedRecipients: [], allowedAssets: [], allowedNetworks: [] });
    const r = evaluatePolicy(p, intent(), { session: 0n, day: 0n });
    assert.equal(r.allowed, false);
  });

  const denials: [string, Partial<ReturnType<typeof policy>>, string][] = [
    ["amount exceeds the per-transaction limit", { maxPerTx: "49999" }, "OVER_PER_TX_LIMIT"],
    ["unauthorized provider", { allowedProviders: ["https://other.example.com"] }, "PROVIDER_NOT_ALLOWED"],
    ["unauthorized recipient", { allowedRecipients: [OTHER] }, "RECIPIENT_NOT_ALLOWED"],
    ["unauthorized asset", { allowedAssets: [{ network: NETWORK, asaId: "31566704" }] }, "ASSET_NOT_ALLOWED"],
    ["unauthorized network", { allowedNetworks: ["algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k"] }, "NETWORK_NOT_ALLOWED"],
  ];
  for (const [name, over, violation] of denials) {
    test(`${name} → denied, never signed or submitted`, async () => {
      const home = tempHome();
      const { coordinator, backend, submitter } = makeCoordinator({ home, policySource: new StaticPolicySource(policy(over)) });
      await assert.rejects(
        coordinator.pay(intent()),
        (e: unknown) => e instanceof PaymentError && e.code === "POLICY_DENIED" && e.message.includes(violation),
      );
      assert.equal((backend as MockSigningBackend).calls.length, 0);
      assert.equal((submitter as MockSubmitter).submits.length, 0);
      const rec = journalOf(home).payments[0];
      assert.deepEqual([rec.state, rec.authorization.decision, rec.authorization.reasons], ["rejected", "deny", [violation]]);
    });
  }

  test("limits compare big integers exactly (no float rounding)", () => {
    const big = "900719925474099312345"; // > Number.MAX_SAFE_INTEGER
    const p = policy({ maxPerTx: big, maxPerSession: big, maxPerDay: big });
    assert.equal(evaluatePolicy(p, intent({ amount: big }), { session: 0n, day: 0n }).allowed, true);
    assert.equal(evaluatePolicy(p, intent({ amount: "900719925474099312346" }), { session: 0n, day: 0n }).allowed, false);
  });

  test("cumulative session limit exceeded (limit itself is inclusive)", async () => {
    const { coordinator } = makeCoordinator({ home: tempHome() }); // maxPerSession 150000
    await coordinator.pay(intent({ paymentId: "pay-session-01" }));
    await coordinator.pay(intent({ paymentId: "pay-session-02", rentalId: "rnt_2" }));
    await coordinator.pay(intent({ paymentId: "pay-session-03", rentalId: "rnt_3" })); // exactly at the limit: allowed
    await assert.rejects(
      coordinator.pay(intent({ paymentId: "pay-session-04", rentalId: "rnt_4" })),
      (e: unknown) => e instanceof PaymentError && e.message.includes("OVER_SESSION_LIMIT"),
    );
  });

  test("cumulative daily limit exceeded across sessions; a new UTC day resets it", async () => {
    const home = tempHome();
    const pol = new StaticPolicySource(policy({ maxPerSession: "1000000", maxPerDay: "100000" }));
    let now = NOW;
    const s1 = makeCoordinator({ home, policySource: pol, sessionId: "s1", now: () => now });
    await s1.coordinator.pay(intent({ paymentId: "pay-day-0001", expiresAt: NOW + 100_000 }));
    await s1.coordinator.pay(intent({ paymentId: "pay-day-0002", expiresAt: NOW + 100_000 }));
    const s2 = makeCoordinator({ home, policySource: pol, sessionId: "s2", now: () => now });
    await assert.rejects(
      s2.coordinator.pay(intent({ paymentId: "pay-day-0003", expiresAt: NOW + 100_000 })),
      (e: unknown) => e instanceof PaymentError && e.message.includes("OVER_DAILY_LIMIT"),
    );
    now = NOW + 86_400; // next UTC day
    await s2.coordinator.pay(intent({ paymentId: "pay-day-0004", expiresAt: NOW + 100_000 }));
  });

  test("concurrent payments cannot jointly exceed the session limit (authorization is atomic)", async () => {
    const pol = new StaticPolicySource(policy({ maxPerSession: "60000" }));
    const { coordinator, backend } = makeCoordinator({ home: tempHome(), policySource: pol });
    const results = await Promise.allSettled([
      coordinator.pay(intent({ paymentId: "pay-race-0001" })),
      coordinator.pay(intent({ paymentId: "pay-race-0002" })),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    assert.equal((backend as MockSigningBackend).calls.length, 1);
  });

  test("policy file is owner-only and validated", async () => {
    const home = tempHome();
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "policy.json"), JSON.stringify(policy()), { mode: 0o644 });
    await assert.rejects(new FilePolicySource(home).load());
    chmodSync(join(home, "policy.json"), 0o600);
    assert.equal((await new FilePolicySource(home).load())?.maxPerTx, "100000");
    writeFileSync(join(home, "policy.json"), JSON.stringify({ ...policy(), maxPerTx: 1.5 }), { mode: 0o600 });
    await assert.rejects(new FilePolicySource(home).load());
  });
});

describe("signer boundary", () => {
  const setup = (over: { backend?: MockSigningBackend | null; pol?: ReturnType<typeof policy> } = {}) => {
    const authority = new PaymentAuthority();
    const backend = over.backend === undefined ? new MockSigningBackend() : over.backend;
    const p = over.pol ?? policy();
    const signer = new GuardedSigner(backend, new StaticPolicySource(p), authority.verifier(), () => NOW);
    const i = intent();
    const auth = authority.issue({
      paymentId: i.paymentId,
      intentHash: intentHash(i),
      policyHash: policyHash(p),
      decidedAt: NOW,
      expiresAt: i.expiresAt,
    });
    return { authority, backend, signer, i, auth, p };
  };
  const signErr = (code: string) => (e: unknown) => e instanceof SignerError && e.code === code;

  test("signs a validated, authorized intent", async () => {
    const { signer, i, auth } = setup();
    const s = await signer.sign(i, auth);
    assert.ok(s.txId && s.signedTxnB64);
  });

  test("signer called without authorization, or with a forged one", async () => {
    const { signer, i, auth, backend } = setup();
    await assert.rejects(signer.sign(i, null), signErr("SIGNER_UNAUTHORIZED"));
    await assert.rejects(signer.sign(i, { ...auth, mac: "0".repeat(64) }), signErr("SIGNER_UNAUTHORIZED"));
    const other = new PaymentAuthority().issue({ ...auth, mac: undefined } as never);
    await assert.rejects(signer.sign(i, other), signErr("SIGNER_UNAUTHORIZED"));
    assert.equal((backend as MockSigningBackend).calls.length, 0);
  });

  test("intent altered after authorization", async () => {
    const { signer, i, auth, backend } = setup();
    for (const altered of [{ amount: "50001" }, { recipient: OTHER }, { asset: { asaId: "31566704" } }, { paymentId: "pay-000000002" }]) {
      await assert.rejects(signer.sign({ ...i, ...altered }, auth), signErr("INTENT_ALTERED"));
    }
    assert.equal((backend as MockSigningBackend).calls.length, 0);
  });

  test("expired intent, changed policy, policy now denying, no backend", async () => {
    const { authority, i, p } = setup();
    const auth = (x = i) =>
      authority.issue({
        paymentId: x.paymentId,
        intentHash: intentHash(x),
        policyHash: policyHash(p),
        decidedAt: NOW,
        expiresAt: x.expiresAt,
      });
    const late = new GuardedSigner(new MockSigningBackend(), new StaticPolicySource(p), authority.verifier(), () => NOW + 1000);
    await assert.rejects(late.sign(i, auth()), signErr("INTENT_EXPIRED"));
    const changed = new GuardedSigner(
      new MockSigningBackend(),
      new StaticPolicySource(policy({ maxPerTx: "1" })),
      authority.verifier(),
      () => NOW,
    );
    await assert.rejects(changed.sign(i, auth()), signErr("SIGNER_POLICY_CHANGED"));
    const none = new GuardedSigner(null, new StaticPolicySource(p), authority.verifier(), () => NOW);
    await assert.rejects(none.sign(i, auth()), signErr("SIGNER_UNAVAILABLE"));
  });

  test("signer failure: payment rejected, nothing submitted, no automatic fallback", async () => {
    const backend = new MockSigningBackend();
    backend.fail = new DefinitiveSigningFailure("hsm refused"); // contractual: nothing signed
    const home = tempHome();
    const { coordinator, submitter } = makeCoordinator({ home, backend });
    await assert.rejects(coordinator.pay(intent()), payErr("SIGNER_FAILED"));
    assert.equal((submitter as MockSubmitter).submits.length, 0);
    assert.equal(journalOf(home).payments[0].state, "rejected");
    const { coordinator: c2 } = makeCoordinator({ home: tempHome(), backend: null });
    await assert.rejects(c2.pay(intent()), payErr("SIGNER_UNAVAILABLE"));
  });
});

describe("journal and coordinator", () => {
  test("happy path: proposed → authorized → signed → submitted → confirmed, with an audit trail", async () => {
    const home = tempHome();
    const { coordinator, submitter } = makeCoordinator({ home });
    const st = await coordinator.pay(intent());
    assert.equal(st.state, "confirmed");
    const rec = journalOf(home).payments[0];
    assert.deepEqual(
      rec.history.map((h: { state: string }) => h.state),
      ["proposed", "authorized", "signed", "submitted", "confirmed"],
    );
    assert.equal(rec.intentHash, intentHash(intent()));
    assert.equal(rec.authorization.decision, "allow");
    assert.ok(rec.signature.signedTxnB64 && rec.signature.txId === st.txId);
    assert.deepEqual((submitter as MockSubmitter).submits, [st.txId]);
  });

  test("transition table is monotonic: terminal states have no exits; signed never goes back", () => {
    assert.deepEqual(TRANSITIONS.confirmed, []);
    assert.deepEqual(TRANSITIONS.rejected, []);
    for (const back of ["proposed", "authorized"] as const) {
      for (const from of ["signed", "submitted", "unknown"] as const) assert.ok(!TRANSITIONS[from].includes(back));
    }
    const rec = { state: "confirmed", history: [] } as never;
    assert.throws(() => PaymentJournal.transition(rec, "unknown", NOW));
  });

  test("duplicate paymentId with different parameters is refused; same parameters return the same payment", async () => {
    const { coordinator, backend, submitter } = makeCoordinator({ home: tempHome() });
    const a = await coordinator.pay(intent());
    await assert.rejects(coordinator.pay(intent({ amount: "40000" })), payErr("DUPLICATE_PAYMENT_ID"));
    await assert.rejects(coordinator.pay(intent({ recipient: OTHER })), payErr("DUPLICATE_PAYMENT_ID"));
    const again = await coordinator.pay(intent());
    assert.deepEqual(again, a);
    assert.equal((backend as MockSigningBackend).calls.length, 1);
    assert.equal((submitter as MockSubmitter).submits.length, 1);
  });

  test("persistence failure before submission: nothing is submitted", async () => {
    const home = tempHome();
    let failing = false;
    const { coordinator, submitter, backend } = makeCoordinator({
      home,
      syncDir: async () => {
        if (failing) throw Object.assign(new Error("EIO"), { code: "EIO" });
      },
    });
    // fail exactly at the "signed" write: proposed + authorized writes succeed first
    const orig = (backend as MockSigningBackend).sign.bind(backend);
    (backend as MockSigningBackend).sign = async (i) => {
      const s = await orig(i);
      failing = true;
      return s;
    };
    await assert.rejects(coordinator.pay(intent()), payErr("PERSISTENCE_FAILED"));
    assert.equal((submitter as MockSubmitter).submits.length, 0);
  });

  test("submission response lost: unknown, same bytes resubmitted, never re-signed", async () => {
    const home = tempHome();
    const sub = new MockSubmitter();
    sub.queue.push(async (req) => {
      sub.record(req.txId); // reached the network
      throw new TypeError("socket hang up"); // response lost
    });
    const { coordinator, backend } = makeCoordinator({ home, submitter: sub });
    await assert.rejects(coordinator.pay(intent()), payErr("PAYMENT_UNKNOWN"));
    const rec = journalOf(home).payments[0];
    assert.equal(rec.state, "unknown");
    const st = await coordinator.pay(intent()); // retry → resubmit same bytes (idempotent)
    assert.equal(st.state, "confirmed");
    assert.equal((backend as MockSigningBackend).calls.length, 1);
    assert.deepEqual(new Set(sub.submits), new Set([rec.signature.txId]));
    assert.deepEqual(sub.ledgerTxIds(), [rec.signature.txId]);
  });

  test("timeout after submission: unknown; recovery by txId lookup without a new submission", async () => {
    const home = tempHome();
    const sub = new MockSubmitter();
    sub.queue.push(async (req) => {
      sub.record(req.txId);
      throw timeout();
    });
    const { coordinator, backend } = makeCoordinator({ home, submitter: sub });
    await assert.rejects(coordinator.pay(intent()), payErr("PAYMENT_UNKNOWN"));
    const st = await coordinator.recover(intent().paymentId);
    assert.equal(st.state, "confirmed");
    assert.equal(sub.submits.length, 1); // lookup found it; no second submission
    assert.equal((backend as MockSigningBackend).calls.length, 1);
  });

  test("a late failure never regresses a confirmed payment", async () => {
    const home = tempHome();
    const sub = new MockSubmitter();
    const started = deferred<void>();
    const gate = deferred<void>();
    sub.queue.push(async () => {
      started.resolve();
      await gate.promise;
      throw timeout();
    });
    const a = makeCoordinator({ home, submitter: sub });
    const b = makeCoordinator({ home, submitter: sub }); // another process, same journal
    const slow = a.coordinator.pay(intent()).catch((e) => e);
    await started.promise;
    const ok = await b.coordinator.recover(intent().paymentId); // resubmits the same bytes → confirmed
    assert.equal(ok.state, "confirmed");
    gate.resolve();
    const late = await slow; // its timeout arrives after confirmation: ignored, resolves to confirmed
    assert.equal(late.state, "confirmed");
    assert.equal(journalOf(home).payments[0].state, "confirmed");
    assert.equal((a.backend as MockSigningBackend).calls.length + (b.backend as MockSigningBackend).calls.length, 1);
  });

  test("duplicate concurrent recovery attempts in one process share one flight", async () => {
    const home = tempHome();
    const sub = new MockSubmitter();
    sub.queue.push(async () => {
      throw timeout();
    });
    const { coordinator } = makeCoordinator({ home, submitter: sub });
    await assert.rejects(coordinator.pay(intent()), payErr("PAYMENT_UNKNOWN"));
    const gate = deferred<void>();
    sub.queue.push(async (req) => {
      await gate.promise;
      sub.record(req.txId);
      return { kind: "confirmed", evidence: "x" };
    });
    const p1 = coordinator.recover(intent().paymentId);
    const p2 = coordinator.recover(intent().paymentId);
    const p3 = coordinator.pay(intent());
    gate.resolve();
    const all = await Promise.all([p1, p2, p3]);
    assert.ok(all.every((s) => s.state === "confirmed"));
    assert.equal(sub.lookups.length, 1);
    assert.equal(sub.submits.length, 2); // original + one recovery resubmission
  });

  test("altered journal intent is detected and rejected before signing", async () => {
    const home = tempHome();
    const sub = new MockSubmitter();
    const first = makeCoordinator({ home, submitter: sub });
    // a proposed record exists; its stored intent is then tampered with on disk
    await first.journal.update((d) => {
      d.payments.push({
        paymentId: "pay-000000001",
        providerUrl: PROVIDER,
        sessionId: "session-1",
        intent: intent(),
        intentHash: intentHash(intent()),
        state: "proposed",
        authorization: null,
        signingClaim: null,
        signature: null,
        submission: { attempts: 0, lastAttemptAt: null, lastResult: null },
        outcome: null,
        history: [{ state: "proposed", at: NOW, note: null }],
        createdAt: NOW,
        updatedAt: NOW,
      });
    });
    const f = join(home, "payments.json");
    const d = JSON.parse(readFileSync(f, "utf8"));
    d.payments[0].intent.recipient = OTHER; // attacker edits the stored intent
    writeFileSync(f, JSON.stringify(d), { mode: 0o600 });
    const { coordinator, backend: b2 } = makeCoordinator({ home, submitter: sub });
    await assert.rejects(coordinator.pay(intent()), payErr("INTENT_ALTERED"));
    assert.equal((b2 as MockSigningBackend).calls.length, 0);
    assert.equal(sub.submits.length, 0);
  });

  test("restart with an authorized-but-unsigned payment re-authorizes against the current policy", async () => {
    const home = tempHome();
    const a = makeCoordinator({ home });
    // simulate a crash between authorization and signing: write the authorized state directly
    await a.journal.update((d) => {
      const i = intent();
      d.payments.push({
        paymentId: i.paymentId,
        providerUrl: PROVIDER,
        sessionId: "session-1",
        intent: i,
        intentHash: intentHash(i),
        state: "authorized",
        authorization: { decision: "allow", reasons: [], policyHash: "0".repeat(64), decidedAt: NOW },
        signingClaim: null,
        signature: null,
        submission: { attempts: 0, lastAttemptAt: null, lastResult: null },
        outcome: null,
        history: [
          { state: "proposed", at: NOW, note: null },
          { state: "authorized", at: NOW, note: null },
        ],
        createdAt: NOW,
        updatedAt: NOW,
      });
    });
    const denied = makeCoordinator({ home, policySource: new StaticPolicySource(policy({ allowedRecipients: [] })) });
    await assert.rejects(denied.coordinator.pay(intent()), payErr("POLICY_DENIED"));
    assert.equal((denied.backend as MockSigningBackend).calls.length, 0);
  });

  test("a journal bound to provider A is refused for provider B", async () => {
    const home = tempHome();
    await makeCoordinator({ home }).coordinator.pay(intent());
    const j = new PaymentJournal(home, "https://provider-b.example.com");
    await assert.rejects(j.read());
  });

  test("no private key or signed transaction leaks through logs, statuses or errors", async () => {
    const home = tempHome();
    const seed = Buffer.alloc(32, 9);
    const sub = new MockSubmitter();
    sub.queue.push(async () => {
      throw timeout();
    });
    const { coordinator, lines } = makeCoordinator({ home, backend: new MockSigningBackend(seed), submitter: sub });
    const outputs: string[] = [];
    await coordinator.pay(intent()).catch((e) => outputs.push(JSON.stringify({ code: e.code, message: e.message })));
    outputs.push(JSON.stringify(await coordinator.recover(intent().paymentId).catch((e) => ({ code: e.code, message: e.message }))));
    outputs.push(JSON.stringify(await coordinator.status(intent().paymentId)));
    const signed = journalOf(home).payments[0].signature.signedTxnB64;
    const status = await coordinator.status(intent().paymentId);
    assert.deepEqual(Object.keys(status).sort(), [
      "amount",
      "asaId",
      "network",
      "paymentId",
      "reason",
      "recipient",
      "rentalId",
      "state",
      "txId",
    ]);
    for (const secret of [signed, seed.toString("base64"), seed.toString("hex")]) {
      for (const t of [...outputs, lines.join("\n")]) assert.ok(!t.includes(secret), "secret leaked");
    }
  });
});

describe("Task 005.3.1: policy snapshot consistency", () => {
  test("policy modified after the coordinator loaded it but before signing → authorization void, backend not called; retry re-evaluates limits", async () => {
    const src = new HookedPolicySource(policy());
    const gate = deferred<void>();
    const loaded = deferred<void>();
    src.hooks.set(1, {
      phase: "after",
      run: async () => {
        loaded.resolve();
        await gate.promise; // barrier: the coordinator holds the OLD snapshot here
      },
    });
    const home = tempHome();
    const { coordinator, backend } = makeCoordinator({ home, policySource: src });
    const p = coordinator.pay(intent());
    await loaded.promise;
    src.current = policy({ maxPerSession: "40000" }); // owner tightens the policy
    gate.resolve();
    await assert.rejects(p, payErr("POLICY_CHANGED"));
    assert.equal((backend as MockSigningBackend).calls.length, 0);
    const rec = journalOf(home).payments[0];
    assert.equal(rec.state, "authorized");
    assert.equal(rec.signingClaim, null, "claim released: the backend provably was not called");
    // retry: a NEW authorization against the new snapshot, spend limits re-evaluated → denied
    await assert.rejects(coordinator.pay(intent()), payErr("POLICY_DENIED"));
    assert.match(journalOf(home).payments[0].authorization.reasons.join(), /OVER_SESSION_LIMIT/);
    assert.equal((backend as MockSigningBackend).calls.length, 0);
  });

  test("policy modified between authorization and signer verification → refused; retry signs under the NEW policy hash", async () => {
    const src = new HookedPolicySource(policy());
    const home = tempHome();
    const changed = policy({ maxPerTx: "90000" }); // still allows the payment
    src.hooks.set(2, {
      phase: "before",
      run: () => {
        // the authorization and claim are durable at this point
        const r = journalOf(home).payments[0];
        assert.equal(r.state, "authorized");
        assert.ok(r.signingClaim);
        src.current = changed;
      },
    });
    const { coordinator, backend } = makeCoordinator({ home, policySource: src });
    await assert.rejects(coordinator.pay(intent()), payErr("POLICY_CHANGED"));
    assert.equal((backend as MockSigningBackend).calls.length, 0);
    const st = await coordinator.pay(intent());
    assert.equal(st.state, "confirmed");
    const rec = journalOf(home).payments[0];
    assert.equal(rec.authorization.policyHash, policyHash(changed));
    assert.equal((backend as MockSigningBackend).calls.length, 1);
    assert.ok(rec.history.some((h: { note: string | null }) => h.note === "authorization void: policy changed"));
  });

  test("a stale snapshot cannot authorize: snapshots are frozen and the authorization expires quickly", async () => {
    const { loadPolicySnapshot, AUTHORIZATION_TTL_SEC } = await import("../src/payments/index.ts");
    const snap = await loadPolicySnapshot(new StaticPolicySource(policy()));
    assert.throws(() => {
      (snap.policy as { maxPerTx: string }).maxPerTx = "999999999";
    });
    assert.throws(() => {
      (snap.policy as { allowedRecipients: string[] }).allowedRecipients.push(OTHER);
    });
    assert.equal(snap.hash, policyHash(policy()));
    // an authorization issued now is useless to a signer AUTHORIZATION_TTL_SEC later
    const authority = new PaymentAuthority();
    const i = intent({ expiresAt: NOW + 3600 });
    const auth = authority.issue({
      paymentId: i.paymentId,
      intentHash: intentHash(i),
      policyHash: policyHash(policy()),
      decidedAt: NOW,
      expiresAt: NOW + AUTHORIZATION_TTL_SEC,
    });
    const later = new GuardedSigner(
      new MockSigningBackend(),
      new StaticPolicySource(policy()),
      authority.verifier(),
      () => NOW + AUTHORIZATION_TTL_SEC,
    );
    await assert.rejects(later.sign(i, auth), (e: unknown) => e instanceof SignerError && e.code === "INTENT_EXPIRED");
  });
});

describe("Task 005.3.1: expired intents and existing payments", () => {
  test("same paymentId retried after expiry recovers the ORIGINAL signed bytes (unknown → confirmed), never re-signs", async () => {
    const home = tempHome();
    let now = NOW;
    const sub = new MockSubmitter();
    sub.queue.push(async () => {
      throw timeout();
    });
    const { coordinator, backend } = makeCoordinator({ home, submitter: sub, now: () => now });
    await assert.rejects(coordinator.pay(intent()), payErr("PAYMENT_UNKNOWN"));
    const before = journalOf(home).payments[0];
    now = NOW + 10_000; // long after expiry
    const st = await coordinator.pay(intent());
    assert.equal(st.state, "confirmed");
    assert.equal((backend as MockSigningBackend).calls.length, 1);
    assert.deepEqual(sub.submits, [before.signature.txId, before.signature.txId], "same txId both times");
    assert.equal(journalOf(home).payments[0].signature.signedTxnB64, before.signature.signedTxnB64);
    // a confirmed payment retried after expiry just reports its status
    assert.equal((await coordinator.pay(intent())).state, "confirmed");
    assert.equal(journalOf(home).payments.length, 1);
  });

  test("existing signed (persisted, never submitted) payment is recovered after expiry without another signature", async () => {
    const home = tempHome();
    let now = NOW;
    const sub = new MockSubmitter();
    const a = makeCoordinator({ home, submitter: sub, now: () => now });
    // persist `signed` then fail the `submitted` write: bytes on disk, nothing sent
    let writes = 0;
    const orig = a.journal.update.bind(a.journal);
    a.journal.update = (fn) => {
      writes++;
      if (writes === 4) return Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }));
      return orig(fn);
    };
    await assert.rejects(a.coordinator.pay(intent()), payErr("PERSISTENCE_FAILED"));
    assert.equal(journalOf(home).payments[0].state, "signed");
    assert.equal(sub.submits.length, 0);
    now = NOW + 10_000;
    const b = makeCoordinator({ home, submitter: sub, now: () => now });
    assert.equal((await b.coordinator.pay(intent())).state, "confirmed");
    assert.equal((b.backend as MockSigningBackend).calls.length, 0, "restarted process did not sign");
    assert.equal((a.backend as MockSigningBackend).calls.length, 1);
  });

  test("expired unsigned intent is rejected: new ones are never recorded; existing unsigned ones become rejected", async () => {
    const home = tempHome();
    const { coordinator, backend } = makeCoordinator({ home, now: () => NOW + 10_000 });
    await assert.rejects(coordinator.pay(intent()), payErr("INTENT_EXPIRED"));
    assert.equal(existsSync(join(home, "payments.json")) ? journalOf(home).payments.length : 0, 0);

    // an authorized-but-unsigned (unclaimed) payment that expires is rejected, not signed
    const h2 = tempHome();
    let now = NOW;
    const src = new HookedPolicySource(policy());
    src.hooks.set(2, {
      phase: "before",
      run: () => {
        src.current = policy({ maxPerTx: "90000" });
      },
    });
    const c = makeCoordinator({ home: h2, policySource: src, now: () => now });
    await assert.rejects(c.coordinator.pay(intent()), payErr("POLICY_CHANGED"));
    now = NOW + 10_000;
    await assert.rejects(c.coordinator.pay(intent()), payErr("INTENT_EXPIRED"));
    const r = journalOf(h2).payments[0];
    assert.equal(r.state, "rejected");
    assert.equal(r.outcome.code, "INTENT_EXPIRED");
    assert.equal((c.backend as MockSigningBackend).calls.length + (backend as MockSigningBackend).calls.length, 0);
  });

  test("altered intent is still rejected after expiry: different parameters → DUPLICATE_PAYMENT_ID; tampered journal → INTENT_ALTERED", async () => {
    const home = tempHome();
    let now = NOW;
    const sub = new MockSubmitter();
    sub.queue.push(async () => {
      throw timeout();
    });
    const { coordinator, backend } = makeCoordinator({ home, submitter: sub, now: () => now });
    await assert.rejects(coordinator.pay(intent()), payErr("PAYMENT_UNKNOWN"));
    now = NOW + 10_000;
    await assert.rejects(coordinator.pay(intent({ amount: "50001" })), payErr("DUPLICATE_PAYMENT_ID"));
    await assert.rejects(coordinator.pay(intent({ recipient: OTHER })), payErr("DUPLICATE_PAYMENT_ID"));
    // tamper with the stored intent of a second, still-unsigned payment
    const j = journalOf(home);
    const i2 = intent({ paymentId: "pay-000000002", expiresAt: NOW + 20_000 });
    j.payments.push({
      ...j.payments[0],
      paymentId: i2.paymentId,
      intent: { ...i2, amount: "1" },
      intentHash: intentHash(i2),
      state: "proposed",
      authorization: null,
      signingClaim: null,
      signature: null,
      outcome: null,
    });
    writeFileSync(join(home, "payments.json"), JSON.stringify(j));
    await assert.rejects(coordinator.pay({ ...i2, amount: "1" }), payErr("DUPLICATE_PAYMENT_ID"));
    await assert.rejects(coordinator.pay(i2), payErr("INTENT_ALTERED"));
    assert.equal((backend as MockSigningBackend).calls.length, 1);
  });

  test("persistence failure after signing leaves the claim: retries never re-sign until the owner resolves it", async () => {
    const home = tempHome();
    const { coordinator, backend, submitter, journal } = makeCoordinator({ home });
    // the `signed` write (3rd journal update) fails before anything reaches the disk
    let writes = 0;
    const orig = journal.update.bind(journal);
    journal.update = (fn) => (++writes === 3 ? Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" })) : orig(fn));
    await assert.rejects(coordinator.pay(intent()), payErr("PERSISTENCE_FAILED"));
    await assert.rejects(coordinator.pay(intent()), payErr("SIGNING_CLAIM_UNRESOLVED"));
    assert.equal((backend as MockSigningBackend).calls.length, 1);
    await assert.rejects(coordinator.resolveSigningClaim("pay-000000001", {} as never), payErr("RESOLUTION_NOT_CONFIRMED"));
    const st = await coordinator.resolveSigningClaim("pay-000000001", {
      ownerConfirmsNoSignatureExists: true,
      evidence: "signer-audit:0001",
      disposition: "abandon",
    });
    assert.equal(st.state, "rejected");
    assert.equal(st.reason, "SIGNING_ABANDONED");
    assert.equal((await coordinator.pay(intent())).state, "rejected");
    assert.equal((backend as MockSigningBackend).calls.length, 1);
    assert.equal((submitter as MockSubmitter).submits.length, 0);
  });
});

describe("Task 005.3.2: ambiguous signing outcomes", () => {
  const unresolvedAfter = async (home: string, c: ReturnType<typeof makeCoordinator>) => {
    const rec = journalOf(home).payments[0];
    assert.equal(rec.state, "authorized");
    assert.equal(rec.signingClaim?.status, "outcome_unknown", "claim retained and marked ambiguous");
    assert.equal(rec.signature, null);
    // retry in the same process and from a second coordinator (as another process would): no signing
    await assert.rejects(c.coordinator.pay(intent()), payErr("SIGNING_CLAIM_UNRESOLVED"));
    const other = makeCoordinator({ home });
    await assert.rejects(other.coordinator.pay(intent()), payErr("SIGNING_CLAIM_UNRESOLVED"));
    assert.deepEqual(await other.coordinator.recoverAll(), [], "recovery never signs an unsigned claim");
    assert.equal((other.backend as MockSigningBackend).calls.length, 0);
    assert.equal((c.backend as MockSigningBackend).calls.length, 1, "no automatic signing retry");
    assert.equal((c.submitter as MockSubmitter).submits.length, 0);
  };

  test("backend throws a contractual DefinitiveSigningFailure before signing → rejected, claim released", async () => {
    const home = tempHome();
    const backend = new MockSigningBackend();
    backend.fail = new DefinitiveSigningFailure("refused before key use");
    const { coordinator } = makeCoordinator({ home, backend });
    await assert.rejects(coordinator.pay(intent()), payErr("SIGNER_FAILED"));
    const rec = journalOf(home).payments[0];
    assert.equal(rec.state, "rejected");
    assert.equal(rec.signingClaim, null);
    assert.equal(backend.produced.length, 0);
  });

  test("backend throws an ordinary error (no contractual proof) → ambiguous, claim retained", async () => {
    const home = tempHome();
    const backend = new MockSigningBackend();
    backend.fail = new Error("connection reset");
    const c = makeCoordinator({ home, backend });
    await assert.rejects(c.coordinator.pay(intent()), payErr("SIGNING_OUTCOME_UNKNOWN"));
    await unresolvedAfter(home, c);
  });

  test("backend completes signing but the response is lost → SIGNING_OUTCOME_UNKNOWN; never re-signed", async () => {
    const home = tempHome();
    const backend = new MockSigningBackend();
    backend.failAfterSigning = timeout();
    const c = makeCoordinator({ home, backend });
    const err = await c.coordinator.pay(intent()).catch((e) => e);
    assert.ok(payErr("SIGNING_OUTCOME_UNKNOWN")(err));
    assert.equal(err.retryable, false);
    assert.doesNotMatch(err.message, /no payment|nothing was signed/i, "must not claim that nothing was signed");
    assert.equal(backend.produced.length, 1, "a signature really exists");
    await unresolvedAfter(home, c);
  });

  test("backend returns malformed data after signing → ambiguous, claim retained", async () => {
    for (const bad of [null, {}, { txId: "", signedTxnB64: "x" }, { txId: "T", signedTxnB64: 5 }]) {
      const home = tempHome();
      const backend = new MockSigningBackend();
      backend.malformedAfterSigning = bad;
      const c = makeCoordinator({ home, backend });
      await assert.rejects(c.coordinator.pay(intent()), payErr("SIGNING_OUTCOME_UNKNOWN"));
      await unresolvedAfter(home, c);
    }
  });

  test("owner resolution is required before an ambiguous claim is abandoned; even then it is never re-signed", async () => {
    const home = tempHome();
    const backend = new MockSigningBackend();
    backend.failAfterSigning = timeout();
    const { coordinator, submitter } = makeCoordinator({ home, backend });
    await assert.rejects(coordinator.pay(intent()), payErr("SIGNING_OUTCOME_UNKNOWN"));
    for (const ack of [undefined, {}, { ownerConfirmsNoSignatureExists: "yes" }]) {
      await assert.rejects(coordinator.resolveSigningClaim("pay-000000001", ack as never), payErr("RESOLUTION_NOT_CONFIRMED"));
    }
    assert.equal(journalOf(home).payments[0].signingClaim.status, "outcome_unknown", "unconfirmed resolution changes nothing");
    const st = await coordinator.resolveSigningClaim("pay-000000001", {
      ownerConfirmsNoSignatureExists: true,
      evidence: "signer-audit:0001",
      disposition: "abandon",
    });
    assert.equal(st.state, "rejected");
    assert.equal(st.reason, "SIGNING_ABANDONED");
    assert.equal((await coordinator.pay(intent())).state, "rejected");
    assert.equal(backend.calls.length, 1);
    assert.equal((submitter as MockSubmitter).submits.length, 0);
  });

  test("leak check: ambiguous outcomes expose no signed bytes in logs or errors", async () => {
    const home = tempHome();
    const backend = new MockSigningBackend(Buffer.alloc(32, 7));
    backend.failAfterSigning = timeout();
    const { coordinator, lines } = makeCoordinator({ home, backend });
    const err = await coordinator.pay(intent()).catch((e) => e);
    const real = await new MockSigningBackend(Buffer.alloc(32, 7)).sign(intent());
    const text = lines.join("\n") + JSON.stringify(err) + err.message;
    assert.ok(!text.includes(real.signedTxnB64));
    assert.ok(!text.includes(real.txId));
  });
});

describe("Task 005.3.3: owner resolution races", () => {
  const ACK = { ownerConfirmsNoSignatureExists: true as const, evidence: "signer-audit:0042", disposition: "abandon" as const };
  /** A journal with one claimed, unsigned payment held by `claim`. */
  const seed = async (claim: { pid: number; host: string; status?: "signing" | "outcome_unknown" }) => {
    const home = tempHome();
    const c = makeCoordinator({ home });
    const i = intent();
    await c.journal.update((d) => {
      d.payments.push({
        paymentId: i.paymentId,
        providerUrl: PROVIDER,
        sessionId: "session-1",
        intent: i,
        intentHash: intentHash(i),
        state: "authorized",
        authorization: { decision: "allow", reasons: [], policyHash: policyHash(policy()), decidedAt: NOW },
        signingClaim: { claimId: "c-1", claimedAt: NOW, policyHash: policyHash(policy()), status: "signing", ...claim },
        signature: null,
        submission: { attempts: 0, lastAttemptAt: null, lastResult: null },
        outcome: null,
        history: [{ state: "authorized", at: NOW, note: null }],
        createdAt: NOW,
        updatedAt: NOW,
      });
    });
    return { home, ...c };
  };

  test("cross-host claim: liveness is never inferred; pay/recover cannot bypass; resolution needs remote-stop evidence", async () => {
    const { home, coordinator, backend } = await seed({ pid: 1, host: "some-other-host.invalid" });
    await assert.rejects(coordinator.pay(intent()), payErr("SIGNING_IN_PROGRESS"));
    assert.deepEqual(await coordinator.recoverAll(), []);
    await assert.rejects(coordinator.resolveSigningClaim("pay-000000001", ACK), payErr("REMOTE_EVIDENCE_REQUIRED"));
    assert.ok(journalOf(home).payments[0].signingClaim, "claim untouched");
    const st = await coordinator.resolveSigningClaim("pay-000000001", { ...ACK, remoteSignerConfirmedStopped: true });
    assert.equal(st.reason, "SIGNING_ABANDONED");
    assert.equal((backend as MockSigningBackend).calls.length, 0);
  });

  test("outcome_unknown claim whose holder is still alive on this host cannot be resolved by another process", async () => {
    // process.ppid is a live process on this host other than us (the test runner's parent)
    const { home, coordinator, backend } = await seed({ pid: process.ppid, host: hostname(), status: "outcome_unknown" });
    await assert.rejects(coordinator.pay(intent()), payErr("SIGNING_CLAIM_UNRESOLVED"));
    await assert.rejects(coordinator.resolveSigningClaim("pay-000000001", ACK), payErr("CLAIM_OWNER_ALIVE"));
    await assert.rejects(
      coordinator.resolveSigningClaim("pay-000000001", { ...ACK, remoteSignerConfirmedStopped: true }),
      payErr("CLAIM_OWNER_ALIVE"),
      "remote evidence does not override a live local holder",
    );
    assert.equal(journalOf(home).payments[0].signingClaim.status, "outcome_unknown");
    assert.equal((backend as MockSigningBackend).calls.length, 0);
  });

  test("the claim holder's own process cannot resolve while its signing flight is still running", async () => {
    const home = tempHome();
    const gate = deferred<void>();
    const entered = deferred<void>();
    const backend = new MockSigningBackend();
    const orig = backend.sign.bind(backend);
    backend.sign = async (i) => {
      entered.resolve();
      await gate.promise;
      return orig(i);
    };
    const { coordinator } = makeCoordinator({ home, backend });
    const p = coordinator.pay(intent());
    await entered.promise;
    await assert.rejects(coordinator.resolveSigningClaim("pay-000000001", ACK), payErr("CLAIM_OWNER_ALIVE"));
    gate.resolve();
    assert.equal((await p).state, "confirmed");
    await assert.rejects(coordinator.resolveSigningClaim("pay-000000001", ACK), payErr("NO_UNRESOLVED_CLAIM"));
    assert.equal(backend.produced.length, 1);
  });

  test("incorrect owner confirmations are refused and change nothing", async () => {
    const { home, coordinator } = await seed({ pid: 999_999_999, host: hostname() });
    for (const bad of [
      undefined,
      {},
      { ...ACK, ownerConfirmsNoSignatureExists: "true" },
      { ...ACK, ownerConfirmsNoSignatureExists: false },
      { ...ACK, evidence: undefined },
      { ...ACK, evidence: "   " },
      { ...ACK, evidence: "short" },
      { ...ACK, disposition: undefined },
      { ...ACK, disposition: "takeover" },
    ]) {
      await assert.rejects(coordinator.resolveSigningClaim("pay-000000001", bad as never), payErr("RESOLUTION_NOT_CONFIRMED"));
    }
    assert.equal(journalOf(home).payments[0].signingClaim.claimId, "c-1");
  });

  test("concurrent resolution attempts serialize: exactly one wins; reauthorize then signs once with a fresh authorization", async () => {
    const { home, coordinator, backend } = await seed({ pid: 999_999_999, host: hostname(), status: "outcome_unknown" });
    const other = makeCoordinator({ home });
    const reauth = { ...ACK, disposition: "reauthorize" as const };
    const results = await Promise.allSettled([
      coordinator.resolveSigningClaim("pay-000000001", reauth),
      other.coordinator.resolveSigningClaim("pay-000000001", reauth),
      other.coordinator.resolveSigningClaim("pay-000000001", ACK),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    for (const r of results) if (r.status === "rejected") assert.ok(payErr("NO_UNRESOLVED_CLAIM")(r.reason));
    const rec = journalOf(home).payments[0];
    if (rec.state === "authorized") {
      assert.equal(rec.authorization, null, "old authorization void");
      // concurrent pay() from two coordinators: one fresh authorization + claim, one signature
      const pays = await Promise.allSettled([coordinator.pay(intent()), other.coordinator.pay(intent())]);
      assert.ok(pays.some((p) => p.status === "fulfilled" && p.value.state === "confirmed"));
      const produced = (backend as MockSigningBackend).produced.length + (other.backend as MockSigningBackend).produced.length;
      assert.equal(produced, 1, "no duplicate signing");
      assert.equal(journalOf(home).payments[0].authorization.decidedAt, NOW);
    } else {
      assert.equal(rec.state, "rejected");
    }
  });

  test("abandon disposition: the same paymentId is never signed again", async () => {
    const { coordinator, backend } = await seed({ pid: 999_999_999, host: hostname() });
    assert.equal((await coordinator.resolveSigningClaim("pay-000000001", ACK)).state, "rejected");
    assert.equal((await coordinator.pay(intent())).state, "rejected");
    assert.equal((backend as MockSigningBackend).calls.length, 0);
  });
});
