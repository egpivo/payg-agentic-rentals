// Task 005.3: payment authorization & signing foundation. Mocks only.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { deferred } from "../../rental-server/test/helpers.ts";
import {
  askChain,
  buildIntent,
  type ChainObservation,
  DefinitiveSigningFailure,
  ephemeralTestSeed,
  evaluatePolicy,
  FilePolicySource,
  GuardedSigner,
  holdsExposure,
  IntentError,
  intentHash,
  isOutstanding,
  MockSigningBackend,
  PaymentAuthority,
  PaymentError,
  PaymentJournal,
  type PaymentRecord,
  planHash,
  policyHash,
  SignerError,
  type SpendingPolicy,
  StaticPolicySource,
  TRANSITIONS,
  VOID_GRACE_SEC,
} from "../src/payments/index.ts";
import type { ReservationRecord } from "../src/secrets-store.ts";
import { tempHome } from "./helpers.ts";
import {
  ASA,
  HookedPolicySource,
  intent,
  MockChainEvidence,
  MockSignerAudit,
  MockSubmitter,
  makeCoordinator,
  NETWORK,
  NOW,
  OTHER,
  PAYER,
  PROVIDER,
  planFor,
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
    const plan = planFor(i);
    const auth = authority.issue({
      paymentId: i.paymentId,
      intentHash: intentHash(i),
      policyHash: policyHash(p),
      txnHash: planHash(plan),
      decidedAt: NOW,
      expiresAt: i.expiresAt,
    });
    return { authority, backend, signer, i, auth, p, plan };
  };
  const signErr = (code: string) => (e: unknown) => e instanceof SignerError && e.code === code;

  test("signs a validated, authorized intent", async () => {
    const { signer, i, auth, plan } = setup();
    const s = await signer.sign(i, plan, auth);
    assert.ok(s.txId && s.signedTxnB64);
  });

  test("signer called without authorization, or with a forged one", async () => {
    const { signer, i, auth, backend, plan } = setup();
    await assert.rejects(signer.sign(i, plan, null), signErr("SIGNER_UNAUTHORIZED"));
    await assert.rejects(signer.sign(i, plan, { ...auth, mac: "0".repeat(64) }), signErr("SIGNER_UNAUTHORIZED"));
    const other = new PaymentAuthority().issue({ ...auth, mac: undefined } as never);
    await assert.rejects(signer.sign(i, plan, other), signErr("SIGNER_UNAUTHORIZED"));
    assert.equal((backend as MockSigningBackend).calls.length, 0);
  });

  test("intent altered after authorization", async () => {
    const { signer, i, auth, backend, plan } = setup();
    for (const altered of [{ amount: "50001" }, { recipient: OTHER }, { asset: { asaId: "31566704" } }, { paymentId: "pay-000000002" }]) {
      await assert.rejects(signer.sign({ ...i, ...altered }, plan, auth), signErr("INTENT_ALTERED"));
    }
    assert.equal((backend as MockSigningBackend).calls.length, 0);
  });

  test("expired intent, changed policy, policy now denying, no backend", async () => {
    const { authority, i, p, plan } = setup();
    const auth = (x = i) =>
      authority.issue({
        paymentId: x.paymentId,
        intentHash: intentHash(x),
        policyHash: policyHash(p),
        txnHash: planHash(plan),
        decidedAt: NOW,
        expiresAt: x.expiresAt,
      });
    const late = new GuardedSigner(new MockSigningBackend(), new StaticPolicySource(p), authority.verifier(), () => NOW + 1000);
    await assert.rejects(late.sign(i, plan, auth()), signErr("INTENT_EXPIRED"));
    const changed = new GuardedSigner(
      new MockSigningBackend(),
      new StaticPolicySource(policy({ maxPerTx: "1" })),
      authority.verifier(),
      () => NOW,
    );
    await assert.rejects(changed.sign(i, plan, auth()), signErr("SIGNER_POLICY_CHANGED"));
    const none = new GuardedSigner(null, new StaticPolicySource(p), authority.verifier(), () => NOW);
    await assert.rejects(none.sign(i, plan, auth()), signErr("SIGNER_UNAVAILABLE"));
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
        transaction: null,
        claimResolutions: [],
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
        transaction: null,
        claimResolutions: [],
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
    const seed = ephemeralTestSeed(); // the payer's (ephemeral) signing key must never appear in outputs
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
    const plan = planFor(i);
    const auth = authority.issue({
      paymentId: i.paymentId,
      intentHash: intentHash(i),
      policyHash: policyHash(policy()),
      txnHash: planHash(plan),
      decidedAt: NOW,
      expiresAt: NOW + AUTHORIZATION_TTL_SEC,
    });
    const later = new GuardedSigner(
      new MockSigningBackend(),
      new StaticPolicySource(policy()),
      authority.verifier(),
      () => NOW + AUTHORIZATION_TTL_SEC,
    );
    await assert.rejects(later.sign(i, plan, auth), (e: unknown) => e instanceof SignerError && e.code === "INTENT_EXPIRED");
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
      transaction: null,
      claimResolutions: [],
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
      ownerAcknowledgesSignatureMayExist: true,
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
      ownerAcknowledgesSignatureMayExist: true,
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
    const backend = new MockSigningBackend();
    backend.failAfterSigning = timeout();
    const { coordinator, lines } = makeCoordinator({ home, backend });
    const err = await coordinator.pay(intent()).catch((e) => e);
    const plan = planFor(intent());
    const real = await new MockSigningBackend().sign({
      intent: intent(),
      unsignedTxnB64: plan.groupB64[plan.paymentIndex],
      txId: plan.txId,
    });
    const text = lines.join("\n") + JSON.stringify(err) + err.message;
    assert.ok(!text.includes(real.signedTxnB64));
    assert.ok(!text.includes(real.txId));
  });
});

describe("Task 005.3.3: owner resolution races", () => {
  const ACK = { ownerAcknowledgesSignatureMayExist: true as const, evidence: "signer-audit:0042", disposition: "abandon" as const };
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
        transaction: null,
        claimResolutions: [],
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
      { ...ACK, ownerAcknowledgesSignatureMayExist: "true" },
      { ...ACK, ownerAcknowledgesSignatureMayExist: false },
      { evidence: "signer-audit:0042", disposition: "reauthorize", ownerAcknowledgesSignatureMayExist: true },
      { evidence: "signer-audit:0042", disposition: "void_expired", ownerConfirmsNoSignatureExists: true },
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
    const reauth = { ownerConfirmsNoSignatureExists: true as const, evidence: "signer-audit:0042", disposition: "reauthorize" as const };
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

describe("Task 005.3.4: resolution evidence", () => {
  const PID = "pay-000000001";
  const ABANDON = { disposition: "abandon" as const, ownerAcknowledgesSignatureMayExist: true as const, evidence: "ticket:OPS-0001" };
  const REAUTH = { disposition: "reauthorize" as const, ownerConfirmsNoSignatureExists: true as const, evidence: "signer-audit:7781" };
  const VOID = { disposition: "void_expired" as const, ownerConfirmsChainChecked: true as const, evidence: "indexer:round-55001" };
  const validUntil = intent().expiresAt + VOID_GRACE_SEC;

  /** A real ambiguous claim: the backend PRODUCED a signature, then the response was lost. */
  const lostAfterSigning = async () => {
    const home = tempHome();
    let now = NOW;
    const backend = new MockSigningBackend();
    backend.failAfterSigning = timeout();
    const c = makeCoordinator({ home, backend, now: () => now });
    await assert.rejects(c.coordinator.pay(intent()), payErr("SIGNING_OUTCOME_UNKNOWN"));
    backend.failAfterSigning = null;
    return { home, ...c, backend, setNow: (t: number) => (now = t) };
  };

  test("signature produced but response lost → reauthorize refused (signer: signature_exists); only abandon, or void_expired after the window", async () => {
    const x = await lostAfterSigning();
    assert.equal(x.backend.produced.length, 1);
    await assert.rejects(x.coordinator.resolveSigningClaim(PID, REAUTH), payErr("REAUTHORIZE_EVIDENCE_INSUFFICIENT"));
    await assert.rejects(x.coordinator.resolveSigningClaim(PID, VOID), payErr("VALIDITY_WINDOW_OPEN"));
    assert.ok(journalOf(x.home).payments[0].signingClaim, "refusals change nothing");
    assert.equal(journalOf(x.home).payments[0].claimResolutions.length, 0);
    await assert.rejects(x.coordinator.pay(intent()), payErr("SIGNING_CLAIM_UNRESOLVED"));
    const st = await x.coordinator.resolveSigningClaim(PID, ABANDON);
    assert.equal(st.reason, "SIGNING_ABANDONED");
    const rec = journalOf(x.home).payments[0];
    assert.equal(rec.claimResolutions[0].signerVerdict, "signature_exists");
    assert.equal(rec.claimResolutions[0].replacementPermitted, false);
    assert.equal(x.backend.calls.length, 1, "never signed again");
  });

  test("transaction signed but not yet submitted (bytes persisted) is never 'resolved': it is recovered with the original bytes", async () => {
    const home = tempHome();
    const sub = new MockSubmitter();
    const c = makeCoordinator({ home, submitter: sub });
    let writes = 0;
    const orig = c.journal.update.bind(c.journal);
    c.journal.update = (fn) => (++writes === 4 ? Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" })) : orig(fn));
    await assert.rejects(c.coordinator.pay(intent()), payErr("PERSISTENCE_FAILED"));
    c.journal.update = orig;
    const signed = journalOf(home).payments[0];
    assert.equal(signed.state, "signed");
    assert.equal(sub.submits.length, 0, "not submitted");
    for (const ack of [ABANDON, REAUTH, VOID]) {
      await assert.rejects(c.coordinator.resolveSigningClaim(PID, ack), payErr("NO_UNRESOLVED_CLAIM"));
    }
    assert.equal((await c.coordinator.pay(intent())).state, "confirmed");
    assert.deepEqual(sub.submits, [signed.signature.txId]);
    assert.equal((c.backend as MockSigningBackend).calls.length, 1);
  });

  test("submitted but unconfirmed is never 'resolved' either: recovery by txId only", async () => {
    const home = tempHome();
    const sub = new MockSubmitter();
    sub.queue.push(async () => {
      throw timeout();
    });
    const c = makeCoordinator({ home, submitter: sub });
    await assert.rejects(c.coordinator.pay(intent()), payErr("PAYMENT_UNKNOWN"));
    for (const ack of [ABANDON, REAUTH, VOID]) {
      await assert.rejects(c.coordinator.resolveSigningClaim(PID, ack), payErr("NO_UNRESOLVED_CLAIM"));
    }
    assert.equal((await c.coordinator.recover(PID)).state, "confirmed");
    assert.equal((c.backend as MockSigningBackend).calls.length, 1);
  });

  test("still within the validity window: chain absence is not accepted, and is not even asked", async () => {
    const x = await lostAfterSigning();
    (x.chainEvidence as MockChainEvidence).answer = "absent_final"; // a (wrong) source claiming absence early
    for (const t of [NOW, intent().expiresAt, validUntil]) {
      x.setNow(t);
      await assert.rejects(x.coordinator.resolveSigningClaim(PID, VOID), payErr("VALIDITY_WINDOW_OPEN"));
    }
    assert.equal((x.chainEvidence as MockChainEvidence).queries.length, 0, "temporary absence is never consulted");
    // reauthorize inside the window still needs the signer, not the chain
    x.setNow(NOW);
    await assert.rejects(x.coordinator.resolveSigningClaim(PID, REAUTH), payErr("REAUTHORIZE_EVIDENCE_INSUFFICIENT"));
    assert.ok(journalOf(x.home).payments[0].signingClaim);
  });

  test("absent after definitive expiry → void_expired (replacement permitted, same paymentId still never re-signed); unknown/present chain refused", async () => {
    const x = await lostAfterSigning();
    x.setNow(validUntil + 1);
    const chain = x.chainEvidence as MockChainEvidence;
    await assert.rejects(x.coordinator.resolveSigningClaim(PID, VOID), payErr("CHAIN_ABSENCE_UNPROVEN")); // default unknown
    chain.answer = "present";
    await assert.rejects(x.coordinator.resolveSigningClaim(PID, VOID), payErr("PAYMENT_ON_CHAIN"));
    await assert.rejects(x.coordinator.resolveSigningClaim(PID, REAUTH), payErr("REAUTHORIZE_INTENT_EXPIRED"));
    assert.ok(journalOf(x.home).payments[0].signingClaim);
    chain.answer = "absent_final";
    const st = await x.coordinator.resolveSigningClaim(PID, VOID);
    assert.equal(st.state, "rejected");
    assert.equal(st.reason, "VOID_EXPIRED_ABSENT");
    const rec = journalOf(x.home).payments[0];
    assert.deepEqual(
      {
        disposition: rec.claimResolutions[0].disposition,
        chain: rec.claimResolutions[0].chainVerdict,
        signer: rec.claimResolutions[0].signerVerdict,
        replacementPermitted: rec.claimResolutions[0].replacementPermitted,
      },
      { disposition: "void_expired", chain: "absent_final", signer: "signature_exists", replacementPermitted: true },
    );
    assert.equal(chain.queries.at(-1)?.lastValidRound, rec.transaction?.lastValid, "absence judged against the journaled lastValid round");
    assert.equal((await x.coordinator.pay(intent())).state, "rejected", "no automatic replacement under the same paymentId");
    assert.equal(x.backend.calls.length, 1);
  });

  test("signer explicitly confirms no signature → reauthorize; then a fresh authorization signs exactly once", async () => {
    const home = tempHome();
    const backend = new MockSigningBackend();
    backend.fail = new Error("connection reset before key use?"); // ambiguous: no contractual proof
    const audit = new MockSignerAudit({ backend });
    const c = makeCoordinator({ home, backend, signerAudit: audit });
    await assert.rejects(c.coordinator.pay(intent()), payErr("SIGNING_OUTCOME_UNKNOWN"));
    backend.fail = null;
    audit.forced = "unknown";
    await assert.rejects(c.coordinator.resolveSigningClaim(PID, REAUTH), payErr("REAUTHORIZE_EVIDENCE_INSUFFICIENT"));
    audit.forced = null; // the signer's own record: nothing produced for this payment
    const st = await c.coordinator.resolveSigningClaim(PID, REAUTH);
    assert.equal(st.state, "authorized");
    const mid = journalOf(home).payments[0];
    assert.equal(mid.authorization, null);
    assert.equal(mid.claimResolutions[0].signerVerdict, "no_signature");
    assert.equal(mid.claimResolutions[0].claim.status, "outcome_unknown", "the resolved claim is preserved for audit");
    assert.equal((await c.coordinator.pay(intent())).state, "confirmed");
    assert.equal(backend.produced.length, 1);
    const fin = journalOf(home).payments[0];
    assert.ok(fin.history.some((h: { note: string | null }) => h.note?.startsWith("signing outcome unknown")));
    assert.ok(fin.history.some((h: { note: string | null }) => h.note?.includes("owner resolution (reauthorize)")));
    assert.equal(fin.claimResolutions.length, 1, "audit trail kept after the payment completed");
  });

  test("no signer audit configured → reauthorize is impossible (fail closed); abandon still works", async () => {
    const home = tempHome();
    const backend = new MockSigningBackend();
    backend.failAfterSigning = timeout();
    const c = makeCoordinator({ home, backend });
    // remove the signer audit entirely
    (c.coordinator as unknown as { d: { signerAudit?: unknown } }).d.signerAudit = undefined;
    await assert.rejects(c.coordinator.pay(intent()), payErr("SIGNING_OUTCOME_UNKNOWN"));
    await assert.rejects(c.coordinator.resolveSigningClaim(PID, REAUTH), payErr("REAUTHORIZE_EVIDENCE_INSUFFICIENT"));
    // a source that throws, or answers garbage, is "unknown" too
    for (const bad of [{ verdict: async () => Promise.reject(new Error("down")) }, { verdict: async () => "yes" }]) {
      (c.coordinator as unknown as { d: { signerAudit?: unknown } }).d.signerAudit = bad;
      await assert.rejects(c.coordinator.resolveSigningClaim(PID, REAUTH), payErr("REAUTHORIZE_EVIDENCE_INSUFFICIENT"));
    }
    assert.equal((await c.coordinator.resolveSigningClaim(PID, ABANDON)).state, "rejected");
  });

  test("two resolvers reauthorize concurrently (barrier between evidence and lock): exactly one wins; concurrent pay() signs once", async () => {
    const home = tempHome();
    const backend = new MockSigningBackend();
    backend.fail = new Error("ambiguous");
    const c1 = makeCoordinator({ home, backend });
    await assert.rejects(c1.coordinator.pay(intent()), payErr("SIGNING_OUTCOME_UNKNOWN"));
    backend.fail = null;
    // both resolvers pass the evidence stage, then wait at the barrier before the locked update
    const gate = deferred<void>();
    let arrived = 0;
    const bothIn = deferred<void>();
    const gatedAudit = {
      verdict: async () => {
        if (++arrived === 2) bothIn.resolve();
        await gate.promise;
        return "no_signature" as const;
      },
    };
    const c2 = makeCoordinator({ home, signerAudit: gatedAudit });
    (c1.coordinator as unknown as { d: { signerAudit?: unknown } }).d.signerAudit = gatedAudit;
    const r1 = c1.coordinator.resolveSigningClaim(PID, REAUTH);
    const r2 = c2.coordinator.resolveSigningClaim(PID, REAUTH);
    await bothIn.promise;
    gate.resolve();
    const results = await Promise.allSettled([r1, r2]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const loser = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.ok(payErr("NO_UNRESOLVED_CLAIM")(loser.reason));
    assert.equal(journalOf(home).payments[0].claimResolutions.length, 1, "one resolution recorded");
    const pays = await Promise.allSettled([c1.coordinator.pay(intent()), c2.coordinator.pay(intent())]);
    assert.ok(pays.some((p) => p.status === "fulfilled" && p.value.state === "confirmed"));
    const produced = backend.produced.length + (c2.backend as MockSigningBackend).produced.length;
    assert.equal(produced, 1, "no duplicate signature");
  });

  test("reauthorization followed by recovery: lost submit after the fresh signature is recovered by txId, one signature", async () => {
    const home = tempHome();
    const backend = new MockSigningBackend();
    backend.fail = new Error("ambiguous");
    const sub = new MockSubmitter();
    const c = makeCoordinator({ home, backend, submitter: sub });
    await assert.rejects(c.coordinator.pay(intent()), payErr("SIGNING_OUTCOME_UNKNOWN"));
    backend.fail = null;
    await c.coordinator.resolveSigningClaim(PID, REAUTH);
    sub.queue.push(async (req) => {
      sub.record(req.txId);
      throw timeout();
    });
    await assert.rejects(c.coordinator.pay(intent()), payErr("PAYMENT_UNKNOWN"));
    const restarted = makeCoordinator({ home, submitter: sub });
    assert.deepEqual(
      (await restarted.coordinator.recoverAll()).map((s) => s.state),
      ["confirmed"],
    );
    assert.equal(backend.produced.length, 1);
    assert.equal((restarted.backend as MockSigningBackend).calls.length, 0);
    assert.equal(journalOf(home).payments[0].claimResolutions.length, 1);
  });

  test("abandoned payment can never be signed again: no later resolution, no pay(), no recovery", async () => {
    const x = await lostAfterSigning();
    await x.coordinator.resolveSigningClaim(PID, ABANDON);
    for (const ack of [REAUTH, VOID, ABANDON]) {
      await assert.rejects(x.coordinator.resolveSigningClaim(PID, ack), payErr("NO_UNRESOLVED_CLAIM"));
    }
    x.setNow(validUntil + 1);
    (x.chainEvidence as MockChainEvidence).answer = "absent_final";
    await assert.rejects(x.coordinator.resolveSigningClaim(PID, VOID), payErr("NO_UNRESOLVED_CLAIM"));
    assert.equal((await x.coordinator.pay(intent())).state, "rejected");
    assert.deepEqual(await x.coordinator.recoverAll(), []);
    assert.equal(x.backend.calls.length, 1);
  });
});

describe("Task 005.4.1: round-based void evidence (A1) and outstanding exposure (A3)", () => {
  const PID = "pay-000000001";
  const ABANDON = { disposition: "abandon" as const, ownerAcknowledgesSignatureMayExist: true as const, evidence: "ticket:OPS-0001" };
  const VOID = { disposition: "void_expired" as const, ownerConfirmsChainChecked: true as const, evidence: "indexer:round-55001" };
  const pastWallClock = intent().expiresAt + VOID_GRACE_SEC + 1;

  const lostAfterSigning = async (over: { amount?: string; policy?: SpendingPolicy } = {}) => {
    const home = tempHome();
    let now = NOW;
    const backend = new MockSigningBackend();
    backend.failAfterSigning = timeout();
    const c = makeCoordinator({
      home,
      backend,
      now: () => now,
      policySource: new StaticPolicySource(over.policy ?? policy()),
    });
    await assert.rejects(c.coordinator.pay(intent(over.amount ? { amount: over.amount } : {})), payErr("SIGNING_OUTCOME_UNKNOWN"));
    backend.failAfterSigning = null;
    return { home, ...c, backend, setNow: (t: number) => (now = t) };
  };

  test("A1: wall-clock expiry is never proof: absence observed at a round ≤ lastValid is refused (ROUND_WINDOW_OPEN)", async () => {
    const x = await lostAfterSigning();
    x.setNow(pastWallClock + 10_000); // far past expiresAt + grace on the wall clock
    const chain = x.chainEvidence as MockChainEvidence;
    chain.answer = "absent_window_open"; // e.g. a network stall: rounds have not reached lastValid
    await assert.rejects(x.coordinator.resolveSigningClaim(PID, VOID), payErr("ROUND_WINDOW_OPEN"));
    assert.ok(journalOf(x.home).payments[0].signingClaim, "claim kept");
    const lv = journalOf(x.home).payments[0].transaction.lastValid as string;
    const fv = journalOf(x.home).payments[0].transaction.firstValid as string;
    const win = { searchedFromRound: fv, searchedToRound: lv };
    chain.observation = { status: "absent", observedRound: lv, ...win }; // exactly lastValid: the txn could still confirm
    await assert.rejects(x.coordinator.resolveSigningClaim(PID, VOID), payErr("ROUND_WINDOW_OPEN"));
    chain.observation = { status: "absent", observedRound: String(BigInt(lv) + 1n), ...win };
    const st = await x.coordinator.resolveSigningClaim(PID, VOID);
    assert.equal(st.reason, "VOID_EXPIRED_ABSENT");
    const res = journalOf(x.home).payments[0].claimResolutions[0];
    assert.equal(res.chainVerdict, "absent_final");
    assert.equal(res.chainObservedRound, String(BigInt(lv) + 1n), "the deciding round is recorded");
  });

  test("A1: an absence answer without a usable round, or a malformed one, is not final evidence", async () => {
    const x = await lostAfterSigning();
    x.setNow(pastWallClock);
    const chain = x.chainEvidence as MockChainEvidence;
    for (const observation of [
      { status: "absent" as const, observedRound: null, searchedFromRound: "0", searchedToRound: "99999999" },
      { status: "absent" as const, observedRound: "-5", searchedFromRound: "0", searchedToRound: "99999999" },
      { status: "absent" as const, observedRound: "1e9", searchedFromRound: "0", searchedToRound: "99999999" },
      { status: "absent" as const, observedRound: "999999999999999999999999", searchedFromRound: "0", searchedToRound: "99999999" },
      { status: "bogus" as unknown as "absent", observedRound: "99999999", searchedFromRound: "0", searchedToRound: "99999999" },
    ]) {
      chain.observation = observation;
      await assert.rejects(x.coordinator.resolveSigningClaim(PID, VOID), payErr("CHAIN_ABSENCE_UNPROVEN"), JSON.stringify(observation));
    }
    chain.observation = null;
    chain.observe = async () => {
      throw new Error("indexer down");
    };
    await assert.rejects(x.coordinator.resolveSigningClaim(PID, VOID), payErr("CHAIN_ABSENCE_UNPROVEN"));
    assert.ok(journalOf(x.home).payments[0].signingClaim);
  });

  test("A1: askChain classifies only against the journaled lastValid; missing txId/lastValid → unknown", async () => {
    const src = new MockChainEvidence();
    src.answer = "absent_final";
    assert.equal((await askChain(src, { intent: intent(), txId: null, firstValidRound: "50", lastValidRound: "100" })).verdict, "unknown");
    assert.equal((await askChain(src, { intent: intent(), txId: "TX", firstValidRound: "50", lastValidRound: null })).verdict, "unknown");
    assert.equal(
      (await askChain(undefined, { intent: intent(), txId: "TX", firstValidRound: "50", lastValidRound: "100" })).verdict,
      "unknown",
    );
    assert.deepEqual(await askChain(src, { intent: intent(), txId: "TX", firstValidRound: "50", lastValidRound: "100" }), {
      verdict: "absent_final",
      observedRound: "101",
    });
    src.answer = "absent_window_open";
    assert.equal(
      (await askChain(src, { intent: intent(), txId: "TX", firstValidRound: "50", lastValidRound: "100" })).verdict,
      "absent_window_open",
    );
  });

  test("A3: an abandoned claim keeps its exposure: later payments are limited as if it may still settle", async () => {
    // session cap 100000; the abandoned payment was 80000, so a further 50000 must be refused
    const x = await lostAfterSigning({ amount: "80000", policy: policy({ maxPerSession: "100000" }) });
    await x.coordinator.resolveSigningClaim(PID, ABANDON);
    assert.equal(journalOf(x.home).payments[0].state, "rejected");
    const second = intent({ paymentId: "pay-000000002", requestId: "req-000000002", rentalId: "rnt_two" });
    await assert.rejects(x.coordinator.pay(second), payErr("POLICY_DENIED"));
    assert.match(journalOf(x.home).payments[1].outcome.evidence, /OVER_SESSION_LIMIT/);
    assert.equal(x.backend.calls.length, 1, "the second payment was never signed");
  });

  test("A3: exposure is released only by evidence: void_expired (chain past lastValid, absent) frees the budget", async () => {
    const x = await lostAfterSigning({ amount: "80000", policy: policy({ maxPerSession: "100000" }) });
    x.setNow(pastWallClock);
    (x.chainEvidence as MockChainEvidence).answer = "absent_final";
    await x.coordinator.resolveSigningClaim(PID, VOID);
    const t = pastWallClock;
    const second = intent({ paymentId: "pay-000000002", requestId: "req-000000002", rentalId: "rnt_two", createdAt: t, expiresAt: t + 90 });
    const st = await x.coordinator.pay(second);
    assert.notEqual(st.reason, "POLICY_DENIED");
    assert.equal(x.backend.calls.length, 2);
  });

  test("A3: holdsExposure separates workflow termination from financial liability", () => {
    const allow = { decision: "allow" as const, reasons: [] as string[], policyHash: "0".repeat(64), decidedAt: NOW };
    const base = { authorization: allow, signature: null, outcome: null };
    const sig = { signedTxnB64: "x" } as unknown as PaymentRecord["signature"];
    const cases: [string, unknown, boolean][] = [
      ["authorized", { ...base, state: "authorized" }, true],
      ["unknown", { ...base, state: "unknown" }, true],
      ["confirmed", { ...base, state: "confirmed" }, true],
      ["abandoned", { ...base, state: "rejected", outcome: { code: "SIGNING_ABANDONED", evidence: null, at: NOW } }, true],
      [
        "rejected after signing (bytes exist)",
        { ...base, state: "rejected", signature: sig, outcome: { code: "PROVIDER_REJECTED", evidence: null, at: NOW } },
        true,
      ],
      ["void_expired", { ...base, state: "rejected", outcome: { code: "VOID_EXPIRED_ABSENT", evidence: null, at: NOW } }, false],
      ["definitive signer failure", { ...base, state: "rejected", outcome: { code: "SIGNER_FAILED", evidence: null, at: NOW } }, false],
      ["policy denied", { ...base, state: "rejected", authorization: { ...allow, decision: "deny" } }, false],
    ];
    for (const [name, rec, want] of cases) assert.equal(holdsExposure(rec as Parameters<typeof holdsExposure>[0]), want, name);
  });

  test("Gate A1.1: absence is final only if the source searched the whole [firstValid, lastValid] window and is synced through it", async () => {
    const x = await lostAfterSigning();
    x.setNow(pastWallClock);
    const chain = x.chainEvidence as MockChainEvidence;
    const t = journalOf(x.home).payments[0].transaction;
    const fv = BigInt(t.firstValid);
    const lv = BigInt(t.lastValid);
    const S = (n: bigint) => String(n);
    const insufficient: [string, ChainObservation][] = [
      ["generic 404: no searched range", { status: "absent", observedRound: S(lv + 10n), searchedFromRound: null, searchedToRound: null }],
      [
        "search starts after firstValid",
        { status: "absent", observedRound: S(lv + 10n), searchedFromRound: S(fv + 1n), searchedToRound: S(lv + 10n) },
      ],
      [
        "search ends before lastValid",
        { status: "absent", observedRound: S(lv + 10n), searchedFromRound: S(fv), searchedToRound: S(lv - 1n) },
      ],
      [
        "lagging source: synced below the end of its claimed search",
        { status: "absent", observedRound: S(lv + 1n), searchedFromRound: S(fv), searchedToRound: S(lv + 5n) },
      ],
      ["malformed range", { status: "absent", observedRound: S(lv + 10n), searchedFromRound: "x", searchedToRound: S(lv) }],
    ];
    for (const [name, observation] of insufficient) {
      chain.observation = observation;
      await assert.rejects(x.coordinator.resolveSigningClaim(PID, VOID), payErr("CHAIN_ABSENCE_UNPROVEN"), name);
    }
    const rec = journalOf(x.home).payments[0];
    assert.ok(rec.signingClaim, "unresolved state preserved");
    assert.deepEqual(rec.claimResolutions, []);
    chain.observation = { status: "absent", observedRound: S(lv + 1n), searchedFromRound: S(fv), searchedToRound: S(lv) };
    assert.equal((await x.coordinator.resolveSigningClaim(PID, VOID)).reason, "VOID_EXPIRED_ABSENT");
  });

  test("Gate A1.2: unresolved, abandoned and signed-unsettled exposure survives the UTC day change and a new session; confirmed spending does not", async () => {
    const pol = new StaticPolicySource(policy({ maxPerSession: "1000000", maxPerDay: "100000" }));
    const dayEnd = Math.floor(NOW / 86_400) * 86_400 + 86_400; // next UTC midnight
    const scenario = async (kind: "unknown_claim" | "abandoned" | "confirmed") => {
      const home = tempHome();
      let now = dayEnd - 60; // 23:59 UTC
      const backend = new MockSigningBackend();
      if (kind !== "confirmed") backend.failAfterSigning = timeout();
      const s1 = makeCoordinator({ home, policySource: pol, sessionId: "s1", backend, now: () => now });
      const first = intent({ paymentId: "pay-utc-0001", amount: "80000", createdAt: now, expiresAt: now + 90 });
      if (kind === "confirmed") assert.equal((await s1.coordinator.pay(first)).state, "confirmed");
      else await assert.rejects(s1.coordinator.pay(first), payErr("SIGNING_OUTCOME_UNKNOWN"));
      if (kind === "abandoned") await s1.coordinator.resolveSigningClaim("pay-utc-0001", ABANDON);
      now = dayEnd + 60; // 00:01 UTC the next day, and a NEW session
      const s2 = makeCoordinator({ home, policySource: pol, sessionId: "s2", now: () => now });
      const second = intent({
        paymentId: "pay-utc-0002",
        requestId: "req-utc-0002",
        rentalId: "rnt_utc2",
        amount: "50000",
        createdAt: now,
        expiresAt: now + 90,
      });
      return s2.coordinator.pay(second);
    };
    for (const kind of ["unknown_claim", "abandoned"] as const) {
      await assert.rejects(
        scenario(kind),
        (e: unknown) => e instanceof PaymentError && e.message.includes("OVER_DAILY_LIMIT"),
        `${kind}: 80000 outstanding + 50000 > 100000 even on the next UTC day in a new session`,
      );
    }
    assert.equal((await scenario("confirmed")).state, "confirmed", "confirmed spending from yesterday is history, not risk");
  });

  test("Gate A1.2: isOutstanding separates outstanding exposure from confirmed spending", () => {
    const allow = { decision: "allow" as const, reasons: [] as string[], policyHash: "0".repeat(64), decidedAt: NOW };
    const r = (state: string, extra: object = {}) => ({ state, authorization: allow, signature: null, outcome: null, ...extra }) as never;
    assert.equal(isOutstanding(r("unknown")), true);
    assert.equal(isOutstanding(r("submitted")), true);
    assert.equal(isOutstanding(r("rejected", { outcome: { code: "SIGNING_ABANDONED", evidence: null, at: NOW } })), true);
    assert.equal(isOutstanding(r("confirmed")), false);
    assert.equal(holdsExposure(r("confirmed")), true, "confirmed still counts toward its own day");
  });
});
