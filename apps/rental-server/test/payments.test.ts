import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ALGORAND_MAINNET_GENESIS_HASH } from "@x402/avm";
import {
  activeRental,
  deferred,
  type Harness,
  json,
  makeHarness,
  newKey,
  quoteRenewal,
  reserve,
  signFor,
  startMockAlgod,
} from "./helpers.ts";

let algod: Awaited<ReturnType<typeof startMockAlgod>>;
before(async () => {
  algod = await startMockAlgod();
});
after(() => algod.close());

async function held(h: Harness, who = newKey()) {
  const { body } = await reserve(h, who.address);
  const key = { "X-Renter-Key": body.renterKey as string };
  const r402 = await h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: key });
  return { rentalId: body.rentalId as string, key, r402, who };
}
const activate = (h: Harness, rentalId: string, key: Record<string, string>, header: string) =>
  h.request(`/rentals/${rentalId}/activate`, { method: "POST", headers: { ...key, "PAYMENT-SIGNATURE": header } });
const view = async (h: Harness, rentalId: string, key: Record<string, string>) =>
  (await (await h.request(`/rentals/${rentalId}`, { headers: key })).json()) as any;

describe("activation", () => {
  test("unpaid request gets 402 with a decodable PAYMENT-REQUIRED for the exact quote", async () => {
    const h = makeHarness();
    const { r402 } = await held(h);
    assert.equal(r402.status, 402);
    const { decodePaymentRequiredHeader } = await import("@x402/core/http");
    const pr = decodePaymentRequiredHeader(r402.headers.get("PAYMENT-REQUIRED") as string);
    assert.equal(pr.accepts[0].amount, "50000");
    assert.equal(pr.accepts[0].asset, "10458941");
    assert.equal(pr.accepts[0].payTo, h.provider);
    assert.equal(pr.accepts[0].network, "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe");
  });

  test("successful activation: verify → claim → settle → ACTIVE, token issued once", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    assert.equal(r.body.rental.state, "ACTIVE");
    assert.equal(r.body.rental.exclusiveUntil, h.clock.t + 300);
    assert.ok(r.body.accessToken.startsWith("at_"));
    assert.deepEqual(h.facilitator.verifyCalls, [r.txId]);
    assert.deepEqual(h.facilitator.settleCalls, [r.txId]);
    const v = await view(h, r.rentalId, r.key);
    assert.equal(v.payments[0].status, "confirmed");
    // Task 011.0: mock settlement is labelled mock; never chain evidence, a round or an explorer link.
    assert.equal(v.mode, "MOCK");
    assert.equal(v.payments[0].evidenceSource, "mock");
    assert.equal(v.payments[0].confirmedRound, null);
    assert.equal(v.payments[0].explorerUrl, null);
    assert.equal(v.payments[0].chainVerifiedAt, null);
    assert.deepEqual(v.payments[0].mock, { settlementId: r.txId, signing: "simulated", confirmation: "simulated_confirmed" });
    assert.ok(v.payments[0].facilitatorSettledAt); // facilitator evidence kept separately
    // the (mock) ledger lookup still ran before confirmation; the simulated round is not recorded
    const row = h.db.prepare("SELECT chain_verified_at, confirmed_round, evidence_source FROM payment_events").get() as any;
    assert.ok(row.chain_verified_at);
    assert.equal(row.confirmed_round, null);
    assert.equal(row.evidence_source, "mock");
    assert.deepEqual(v.attestation, { source: "provider", onChain: false });
  });

  test("payer mismatch: 409, no verify, no settle, rental stays HELD", async () => {
    const h = makeHarness();
    const { rentalId, key, r402 } = await held(h);
    const intruder = newKey();
    const s = await signFor(r402, intruder.keyB64, algod.url);
    const res = await activate(h, rentalId, key, s.header);
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as any).error, "PAYER_MISMATCH");
    assert.equal(h.facilitator.settleCalls.length, 0);
    assert.equal((await view(h, rentalId, key)).state, "HELD");
  });

  for (const [name, tamper, code] of [
    ["wrong asset", (r: any) => ({ ...r, asset: "31566704" }), "WRONG_ASSET"],
    ["wrong amount", (r: any) => ({ ...r, amount: "40000" }), "WRONG_AMOUNT"],
    ["wrong receiver", (r: any) => ({ ...r, payTo: newKey().address }), "WRONG_RECEIVER"],
  ] as const) {
    test(`${name}: 402 ${code}, never settled`, async () => {
      const h = makeHarness();
      const { rentalId, key, r402, who } = await held(h);
      const s = await signFor(r402, who.keyB64, algod.url, tamper);
      const res = await activate(h, rentalId, key, s.header);
      assert.equal(res.status, 402);
      assert.equal(((await res.json()) as any).error, code);
      assert.ok(res.headers.get("PAYMENT-REQUIRED"));
      assert.equal(h.facilitator.settleCalls.length, 0);
      assert.equal(h.facilitator.verifyCalls.length, 0);
    });
  }

  test("invalid network: transaction for another genesis is rejected", async () => {
    const mainnetAlgod = await startMockAlgod(ALGORAND_MAINNET_GENESIS_HASH);
    try {
      const h = makeHarness();
      const { rentalId, key, r402, who } = await held(h);
      const s = await signFor(r402, who.keyB64, mainnetAlgod.url);
      const res = await activate(h, rentalId, key, s.header);
      assert.equal(res.status, 402);
      assert.equal(((await res.json()) as any).error, "INVALID_NETWORK");
      assert.equal(h.facilitator.settleCalls.length, 0);
    } finally {
      mainnetAlgod.close();
    }
  });

  test("accepted requirements for another network do not match", async () => {
    const h = makeHarness();
    const { rentalId, key, r402, who } = await held(h);
    const s = await signFor(r402, who.keyB64, algod.url);
    s.payload.accepted = { ...s.payload.accepted, network: "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k" };
    const { encodePaymentSignatureHeader } = await import("@x402/core/http");
    const res = await activate(h, rentalId, key, encodePaymentSignatureHeader(s.payload));
    assert.equal(res.status, 402);
    assert.equal(h.facilitator.settleCalls.length, 0);
  });

  test("expired hold: 410, nothing verified or settled", async () => {
    const h = makeHarness();
    const { rentalId, key, r402, who } = await held(h);
    const s = await signFor(r402, who.keyB64, algod.url);
    h.clock.advance(80); // inside settle safety margin (hold 90, safety 15)
    let res = await activate(h, rentalId, key, s.header);
    assert.equal(res.status, 410);
    h.clock.advance(20);
    res = await activate(h, rentalId, key, s.header);
    assert.equal(res.status, 410);
    assert.equal((await view(h, rentalId, key)).state, "EXPIRED");
    assert.equal(h.facilitator.verifyCalls.length + h.facilitator.settleCalls.length, 0);
  });

  test("duplicate transaction id: repeat returns stored result, no second settle, no token reissue", async () => {
    const h = makeHarness();
    const { rentalId, key, r402, who } = await held(h);
    const s = await signFor(r402, who.keyB64, algod.url);
    const first = (await (await activate(h, rentalId, key, s.header)).json()) as any;
    const res = await activate(h, rentalId, key, s.header);
    const second = (await res.json()) as any;
    assert.equal(res.status, 200);
    assert.ok(first.accessToken);
    assert.equal(second.accessToken, undefined);
    assert.equal(second.accessTokenIssued, true);
    assert.equal(h.facilitator.settleCalls.length, 1);
  });

  test("a txid already used for one rental cannot pay another", async () => {
    const h = makeHarness();
    const who = newKey();
    const r = await activeRental(h, algod.url, who);
    h.clock.advance(301); // first rental expired, resource free
    const { body } = await reserve(h, who.address);
    const res = await activate(h, body.rentalId, { "X-Renter-Key": body.renterKey }, r.header);
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as any).error, "TX_ALREADY_USED");
    assert.equal(h.facilitator.settleCalls.length, 1);
  });

  test("facilitator verification failure: 402 VERIFY_FAILED, no claim, rental HELD", async () => {
    const h = makeHarness();
    h.facilitator.verifyImpl = async () => ({ isValid: false, invalidReason: "simulation_failed" });
    const { rentalId, key, r402, who } = await held(h);
    const s = await signFor(r402, who.keyB64, algod.url);
    const res = await activate(h, rentalId, key, s.header);
    assert.equal(res.status, 402);
    assert.equal(((await res.json()) as any).error, "VERIFY_FAILED");
    assert.equal(h.facilitator.settleCalls.length, 0);
    assert.equal((await view(h, rentalId, key)).state, "HELD");
    assert.equal((await view(h, rentalId, key)).payments.length, 0);
  });
});

describe("unresolved settlement", () => {
  test("unknown outcome: 202, stays UNKNOWN and occupying, retries never re-settle, no access", async () => {
    const h = makeHarness();
    h.facilitator.settleImpl = async () => {
      throw new Error("socket hang up");
    };
    const { rentalId, key, r402, who } = await held(h);
    const s = await signFor(r402, who.keyB64, algod.url);
    let res = await activate(h, rentalId, key, s.header);
    assert.equal(res.status, 202);
    assert.equal(((await res.json()) as any).state, "UNKNOWN");
    res = await activate(h, rentalId, key, s.header);
    assert.equal(res.status, 202);
    assert.equal(h.facilitator.settleCalls.length, 1);
    const other = await reserve(h, newKey().address, "agent-b");
    assert.equal(other.res.status, 409);
    assert.equal(other.body.error, "OCCUPIED");
    // a different signature for the same rental is refused while unresolved
    const s2 = await signFor(r402, who.keyB64, algod.url, (r) => ({ ...r, maxTimeoutSeconds: 61 }));
    res = await activate(h, rentalId, key, s2.header);
    assert.equal(res.status, 409);
    assert.equal(h.facilitator.settleCalls.length, 1);
    h.clock.advance(1000); // UNKNOWN is never lazily expired
    assert.equal((await view(h, rentalId, key)).state, "UNKNOWN");
  });

  test("reconciliation: found on chain → ACTIVE; token delivered on the next activate call", async () => {
    const h = makeHarness();
    h.facilitator.settleImpl = async () => ({
      success: false,
      errorReason: "timeout_waiting_confirmation",
      transaction: "",
      network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe",
    });
    const { rentalId, key, r402, who } = await held(h);
    const s = await signFor(r402, who.keyB64, algod.url);
    assert.equal((await activate(h, rentalId, key, s.header)).status, 202);
    h.chain.results.set(s.txId, {
      status: "found",
      tx: {
        txId: s.txId,
        confirmedRound: 1003,
        roundTime: h.clock.t + 3,
        sender: who.address,
        receiver: h.provider,
        assetId: "10458941",
        amount: 50000n,
      },
    });
    const rep = await h.reconciler.runOnce();
    assert.deepEqual(rep.confirmed, [s.txId]);
    const v = await view(h, rentalId, key);
    assert.equal(v.state, "ACTIVE");
    assert.equal(v.exclusiveUntil, h.clock.t + 3 + 300); // clock starts at block time
    assert.equal(v.payments[0].confirmedRound, null); // mock mode: the simulated round is never shown
    assert.equal(v.payments[0].evidenceSource, "mock");
    assert.equal(v.payments[0].explorerUrl, null);
    const res = await h.request(`/rentals/${rentalId}/activate`, { method: "POST", headers: key });
    const out = (await res.json()) as any;
    assert.equal(res.status, 200);
    assert.ok(out.accessToken);
    assert.equal(h.facilitator.settleCalls.length, 1);
  });

  test("definitive failure only after lastValid + absence; then a new signature may pay", async () => {
    const h = makeHarness();
    let n = 0;
    h.facilitator.settleImpl = async (_p, txId) =>
      ++n === 1
        ? { success: false, errorReason: "insufficient_funds", transaction: "", network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe" }
        : { success: true, transaction: txId, network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe" };
    const { rentalId, key, r402, who } = await held(h);
    const s = await signFor(r402, who.keyB64, algod.url);
    assert.equal((await activate(h, rentalId, key, s.header)).status, 202);
    const lastValid = (h.db.prepare("SELECT last_valid FROM payment_events WHERE tx_id = ?").get(s.txId) as any).last_valid;

    // not found but lastValid not yet passed: not proof
    h.chain.results.set(s.txId, { status: "not_found", nodeRound: lastValid, indexerRound: lastValid });
    assert.deepEqual((await h.reconciler.runOnce()).stillUnknown, [s.txId]);
    // lookup error: not proof
    h.chain.results.set(s.txId, { status: "error", reason: "503" });
    assert.deepEqual((await h.reconciler.runOnce()).stillUnknown, [s.txId]);
    // in pool: not proof
    h.chain.results.set(s.txId, { status: "pending" });
    assert.deepEqual((await h.reconciler.runOnce()).stillUnknown, [s.txId]);
    // indexer behind lastValid: not proof
    h.chain.results.set(s.txId, { status: "not_found", nodeRound: lastValid + 5, indexerRound: lastValid });
    assert.deepEqual((await h.reconciler.runOnce()).stillUnknown, [s.txId]);
    // proven absent
    h.chain.results.set(s.txId, { status: "not_found", nodeRound: lastValid + 1, indexerRound: lastValid + 1 });
    assert.deepEqual((await h.reconciler.runOnce()).failed, [s.txId]);
    assert.equal((await view(h, rentalId, key)).state, "HELD");

    // the failed txid itself is never settled again
    let res = await activate(h, rentalId, key, s.header);
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as any).error, "TX_FAILED");
    // a fresh signature can now pay
    const r402b = await h.request(`/rentals/${rentalId}/activate`, { method: "POST", headers: key });
    const s2 = await signFor(r402b, who.keyB64, algod.url, (r) => ({ ...r, maxTimeoutSeconds: 61 }));
    s2.payload.accepted = (await import("@x402/core/http")).decodePaymentRequiredHeader(
      r402b.headers.get("PAYMENT-REQUIRED") as string,
    ).accepts[0];
    res = await activate(h, rentalId, key, (await import("@x402/core/http")).encodePaymentSignatureHeader(s2.payload));
    assert.equal(res.status, 200);
    assert.deepEqual(h.facilitator.settleCalls, [s.txId, s2.txId]);
    // audit history keeps the failed attempt
    const v = await view(h, rentalId, key);
    assert.deepEqual(
      v.payments.map((p: any) => p.status),
      ["failed", "confirmed"],
    );
  });

  test("late confirmation (facilitator path): refund_due, rental EXPIRED, no token", async () => {
    const h = makeHarness();
    const gate = deferred<void>();
    h.facilitator.settleImpl = async (_p, txId) => {
      await gate.promise;
      return { success: true, transaction: txId, network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe" };
    };
    const { rentalId, key, r402, who } = await held(h);
    const s = await signFor(r402, who.keyB64, algod.url);
    const pending = activate(h, rentalId, key, s.header);
    await new Promise((r) => setTimeout(r, 20));
    h.clock.advance(120); // settlement returns after the hold
    gate.resolve();
    const res = await pending;
    const out = (await res.json()) as any;
    assert.equal(res.status, 410);
    assert.deepEqual(out.refund, { status: "due", txId: s.txId });
    assert.equal(out.accessToken, undefined);
    assert.ok(res.headers.get("PAYMENT-RESPONSE"));
    const v = await view(h, rentalId, key);
    assert.equal(v.state, "EXPIRED");
    assert.equal(v.payments[0].status, "refund_due");
    assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM access_tokens").get()!.n, 0);
  });

  test("late confirmation (reconciler path): block time after hold → refund_due", async () => {
    const h = makeHarness();
    h.facilitator.settleImpl = async () => {
      throw new Error("timeout");
    };
    const { rentalId, key, r402, who } = await held(h);
    const s = await signFor(r402, who.keyB64, algod.url);
    await activate(h, rentalId, key, s.header);
    h.chain.results.set(s.txId, {
      status: "found",
      tx: {
        txId: s.txId,
        confirmedRound: 1009,
        roundTime: h.clock.t + 95,
        sender: who.address,
        receiver: h.provider,
        assetId: "10458941",
        amount: 50000n,
      },
    });
    await h.reconciler.runOnce();
    const v = await view(h, rentalId, key);
    assert.equal(v.state, "EXPIRED");
    assert.equal(v.payments[0].status, "refund_due");
  });

  test("on-chain details that do not match are never activated", async () => {
    const h = makeHarness();
    h.facilitator.settleImpl = async () => {
      throw new Error("timeout");
    };
    const { rentalId, key, r402, who } = await held(h);
    const s = await signFor(r402, who.keyB64, algod.url);
    await activate(h, rentalId, key, s.header);
    h.chain.results.set(s.txId, {
      status: "found",
      tx: {
        txId: s.txId,
        confirmedRound: 1,
        roundTime: h.clock.t,
        sender: who.address,
        receiver: h.provider,
        assetId: "10458941",
        amount: 1n,
      },
    });
    assert.deepEqual((await h.reconciler.runOnce()).mismatched, [s.txId]);
    assert.equal((await view(h, rentalId, key)).state, "UNKNOWN");
  });

  test("reconciliation after server restart: orphaned SETTLING resolved without another settle call", async () => {
    const h1 = makeHarness();
    h1.facilitator.settleImpl = () => new Promise(() => {}); // process "dies" mid-settle
    const { rentalId, key, r402, who } = await held(h1);
    const s = await signFor(r402, who.keyB64, algod.url);
    void activate(h1, rentalId, key, s.header);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h1.facilitator.settleCalls.length, 1);

    // restart: new process (fresh in-flight set, fresh facilitator) on the same database
    const h2 = makeHarness({ dbPath: h1.dbPath, clock: h1.clock, provider: h1.provider });
    assert.equal((await view(h2, rentalId, key)).state, "SETTLING");
    // a client retry during the outage does not settle again
    assert.equal((await activate(h2, rentalId, key, s.header)).status, 202);
    // too fresh: left alone
    h2.chain.fallback = { status: "error", reason: "should not be called yet" };
    assert.equal((await h2.reconciler.runOnce()).checked, 0);
    h1.clock.advance(31);
    h2.chain.results.set(s.txId, {
      status: "found",
      tx: {
        txId: s.txId,
        confirmedRound: 1004,
        roundTime: h1.clock.t - 25,
        sender: who.address,
        receiver: h2.provider,
        assetId: "10458941",
        amount: 50000n,
      },
    });
    const rep = await h2.reconciler.runOnce();
    assert.deepEqual(rep.confirmed, [s.txId]);
    assert.equal((await view(h2, rentalId, key)).state, "ACTIVE");
    assert.equal(h2.facilitator.settleCalls.length, 0);
    assert.equal(h1.facilitator.settleCalls.length, 1);
  });
});

describe("renewal", () => {
  test("successful renewal extends from the current expiry", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const until = r.body.rental.exclusiveUntil;
    h.clock.advance(100);
    const { status, quote, r402 } = await quoteRenewal(h, r.rentalId, r.key);
    assert.equal(status, 201);
    assert.equal(quote.currentUntil, until);
    assert.equal(quote.projectedUntil, until + 300);
    assert.equal(r402.status, 402);
    const s = await signFor(r402, r.who.keyB64, algod.url);
    const res = await h.request(`/renewals/${quote.renewalId}/pay`, {
      method: "POST",
      headers: { ...r.key, "PAYMENT-SIGNATURE": s.header },
    });
    const out = (await res.json()) as any;
    assert.equal(res.status, 200);
    assert.deepEqual(out.renewal, { renewalId: quote.renewalId, state: "APPLIED", previousUntil: until, newUntil: until + 300 });
    assert.ok(res.headers.get("PAYMENT-RESPONSE"));
    assert.equal((await view(h, r.rentalId, r.key)).exclusiveUntil, until + 300);
  });

  test("expired renewal quote: 410, never settled", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const { quote, r402 } = await quoteRenewal(h, r.rentalId, r.key);
    const s = await signFor(r402, r.who.keyB64, algod.url);
    h.clock.advance(61);
    const res = await h.request(`/renewals/${quote.renewalId}/pay`, {
      method: "POST",
      headers: { ...r.key, "PAYMENT-SIGNATURE": s.header },
    });
    assert.equal(res.status, 410);
    assert.equal(((await res.json()) as any).error, "QUOTE_EXPIRED");
    assert.equal(h.facilitator.settleCalls.length, 1);
  });

  test("too close to expiry: quote refused", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    h.clock.advance(260);
    const res = await h.request(`/rentals/${r.rentalId}/renewals`, json({ durationSec: 300, idempotencyKey: "x" }, r.key));
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as any).error, "TOO_CLOSE_TO_EXPIRY");
  });

  test("duplicate renewal payment: a second txid for the same renewal is refused and never settled", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const { quote, r402 } = await quoteRenewal(h, r.rentalId, r.key);
    const s1 = await signFor(r402, r.who.keyB64, algod.url);
    const s2 = await signFor(r402, r.who.keyB64, algod.url, (q) => ({ ...q, maxTimeoutSeconds: 61 }));
    const { decodePaymentRequiredHeader, encodePaymentSignatureHeader } = await import("@x402/core/http");
    s2.payload.accepted = decodePaymentRequiredHeader(r402.headers.get("PAYMENT-REQUIRED") as string).accepts[0];
    const pay = (hdr: string) =>
      h.request(`/renewals/${quote.renewalId}/pay`, { method: "POST", headers: { ...r.key, "PAYMENT-SIGNATURE": hdr } });
    assert.equal((await pay(s1.header)).status, 200);
    const res = await pay(encodePaymentSignatureHeader(s2.payload));
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as any).error, "RENEWAL_PAYMENT_EXISTS");
    assert.equal((await pay(s1.header)).status, 200); // same txid: stored result
    assert.deepEqual(h.facilitator.settleCalls.slice(1), [s1.txId]);
  });

  test("release while a renewal is settling: 409 RENEWAL_IN_PROGRESS; renewal then applies (Task 004.2)", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const started = deferred<void>();
    const gate = deferred<void>();
    h.facilitator.settleImpl = async (_p, txId) => {
      started.resolve();
      await gate.promise;
      return { success: true, transaction: txId, network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe" };
    };
    const { quote, r402 } = await quoteRenewal(h, r.rentalId, r.key);
    const s = await signFor(r402, r.who.keyB64, algod.url);
    const pending = h.request(`/renewals/${quote.renewalId}/pay`, { method: "POST", headers: { ...r.key, "PAYMENT-SIGNATURE": s.header } });
    await started.promise;
    const rel = await h.request(`/rentals/${r.rentalId}/release`, { method: "POST", headers: r.key });
    assert.equal(rel.status, 409);
    assert.equal(((await rel.json()) as any).error, "RENEWAL_IN_PROGRESS");
    gate.resolve();
    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as any).renewal.state, "APPLIED");
    assert.equal((await h.request(`/rentals/${r.rentalId}/release`, { method: "POST", headers: r.key })).status, 200);
    const v = await view(h, r.rentalId, r.key);
    assert.equal(v.state, "ENDED");
    assert.equal(v.endReason, "released");
  });

  test("unknown renewal: no new quote until reconciled; retry never re-settles", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    h.facilitator.settleImpl = async () => {
      throw new Error("timeout");
    };
    const { quote, r402 } = await quoteRenewal(h, r.rentalId, r.key);
    const s = await signFor(r402, r.who.keyB64, algod.url);
    const pay = () =>
      h.request(`/renewals/${quote.renewalId}/pay`, { method: "POST", headers: { ...r.key, "PAYMENT-SIGNATURE": s.header } });
    assert.equal((await pay()).status, 202);
    assert.equal((await pay()).status, 202);
    const q2 = await h.request(`/rentals/${r.rentalId}/renewals`, json({ durationSec: 300, idempotencyKey: "another" }, r.key));
    assert.equal(q2.status, 409);
    assert.equal(((await q2.json()) as any).error, "RENEWAL_IN_PROGRESS");
    assert.equal(h.facilitator.settleCalls.length, 2); // activation + this renewal, once
    h.chain.results.set(s.txId, {
      status: "found",
      tx: {
        txId: s.txId,
        confirmedRound: 1006,
        roundTime: h.clock.t + 3,
        sender: r.who.address,
        receiver: h.provider,
        assetId: "10458941",
        amount: 50000n,
      },
    });
    await h.reconciler.runOnce();
    const out = (await (await pay()).json()) as any;
    assert.equal(out.renewal.state, "APPLIED");
    assert.equal(out.renewal.newUntil, r.body.rental.exclusiveUntil + 300);
  });
});
