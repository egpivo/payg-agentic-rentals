// Regression tests for the Task 004.1 adversarial review findings.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ALGORAND_TESTNET, type Resource, USDC_TESTNET_ASA } from "@payg/rental-domain";
import { ALGORAND_MAINNET_GENESIS_HASH, ALGORAND_TESTNET_GENESIS_HASH } from "@x402/avm";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { AlgorandChainClient } from "../src/chain.ts";
import { Reconciler } from "../src/reconciler.ts";
import {
  activeRental,
  axferOf,
  deferred,
  type Harness,
  makeHarness,
  newKey,
  newRenterKey,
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

const NET = "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe";

// ------------------------------------------------------------------ stub algod/indexer
type Route = { status: number; body: unknown };
function stubFetch(routes: Record<string, Route>) {
  const calls: string[] = [];
  const f = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const key = `${url.host}${url.pathname}`;
    calls.push(key);
    const hit = Object.entries(routes).find(([k]) => key === k || (k.endsWith("*") && key.startsWith(k.slice(0, -1))));
    const r = hit ? hit[1] : { status: 404, body: { message: "not found" } };
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return { f, calls };
}
function network(o: {
  algodGenesis?: unknown;
  algodRound?: unknown;
  algodStatus?: number;
  healthStatus?: number;
  indexerRound?: unknown;
  blockStatus?: number;
  blockGenesis?: unknown;
  tx?: Route;
  pending?: Route;
}) {
  const indexerRound = o.indexerRound ?? 2000;
  const routes: Record<string, Route> = {
    "algod.test/v2/transactions/params": {
      status: o.algodStatus ?? 200,
      body: { ...(o.algodGenesis === undefined ? {} : { "genesis-hash": o.algodGenesis }), "last-round": o.algodRound ?? 2000 },
    },
    "idx.test/health": { status: o.healthStatus ?? 200, body: { round: indexerRound, "is-migrating": false, "db-available": true } },
    [`idx.test/v2/blocks/${indexerRound}`]: {
      status: o.blockStatus ?? 200,
      body: { round: indexerRound, ...(o.blockGenesis === undefined ? {} : { "genesis-hash": o.blockGenesis }) },
    },
    "idx.test/v2/transactions": o.tx ?? { status: 200, body: { "current-round": indexerRound, transactions: [] } },
    "algod.test/v2/transactions/pending/*": o.pending ?? { status: 404, body: { message: "not found" } },
  };
  const s = stubFetch(routes);
  return { client: new AlgorandChainClient("http://algod.test", "http://idx.test", ALGORAND_TESTNET_GENESIS_HASH, s.f), calls: s.calls };
}
const TESTNET_OK = { algodGenesis: ALGORAND_TESTNET_GENESIS_HASH, blockGenesis: ALGORAND_TESTNET_GENESIS_HASH };

describe("P1 network identity before absence evidence", () => {
  test("verified TestNet endpoints: not_found carries rounds read before the lookup", async () => {
    const { client, calls } = network(TESTNET_OK);
    const r = await client.lookup("TXA");
    assert.deepEqual(r, { status: "not_found", nodeRound: 2000, indexerRound: 2000 });
    assert.deepEqual(calls.slice(0, 4), [
      "algod.test/v2/transactions/params",
      "idx.test/health",
      "idx.test/v2/blocks/2000",
      "idx.test/v2/transactions",
    ]);
  });

  const cases: [string, Parameters<typeof network>[0], RegExp][] = [
    ["wrong-network algod", { ...TESTNET_OK, algodGenesis: ALGORAND_MAINNET_GENESIS_HASH }, /algod_wrong_network/],
    ["wrong-network indexer", { ...TESTNET_OK, blockGenesis: ALGORAND_MAINNET_GENESIS_HASH }, /indexer_wrong_network/],
    ["indexer identity unavailable (block 404)", { ...TESTNET_OK, blockStatus: 404 }, /indexer_identity_unavailable_404/],
    ["indexer identity unavailable (block 500)", { ...TESTNET_OK, blockStatus: 500 }, /indexer_identity_unavailable_500/],
    ["algod non-200", { ...TESTNET_OK, algodStatus: 503 }, /algod_params_503/],
    ["indexer health non-200", { ...TESTNET_OK, healthStatus: 500 }, /indexer_health_500/],
    ["algod genesis missing", { blockGenesis: ALGORAND_TESTNET_GENESIS_HASH }, /algod_genesis_missing/],
    ["algod genesis invalid type", { ...TESTNET_OK, algodGenesis: 42 }, /algod_genesis_missing/],
    ["indexer genesis missing", { algodGenesis: ALGORAND_TESTNET_GENESIS_HASH }, /indexer_genesis_missing/],
    ["algod round missing", { ...TESTNET_OK, algodRound: "x" }, /algod_round_missing/],
    ["indexer round invalid", { ...TESTNET_OK, indexerRound: -1 }, /indexer_round_missing/],
  ];
  for (const [name, cfg, reason] of cases) {
    test(`${name} → error, never not_found`, async () => {
      const r = await network(cfg).client.lookup("TXA");
      assert.equal(r.status, "error");
      assert.match((r as any).reason, reason);
    });
  }

  test("found tx with a wrong-network genesis hash is rejected", async () => {
    const tx = {
      status: 200,
      body: {
        "current-round": 2000,
        transactions: [
          {
            id: "TXA",
            "tx-type": "axfer",
            "confirmed-round": 1,
            "round-time": 1,
            sender: "S",
            "genesis-hash": ALGORAND_MAINNET_GENESIS_HASH,
            "asset-transfer-transaction": { receiver: "R", "asset-id": 10458941, amount: 1 },
          },
        ],
      },
    };
    const r = await network({ ...TESTNET_OK, tx }).client.lookup("TXA");
    assert.equal(r.status, "error");
  });

  test("another network whose round exceeds lastValid never marks a payment failed", async () => {
    const h = makeHarness();
    h.facilitator.settleImpl = async () => {
      throw new Error("timeout");
    };
    const who = newKey();
    const { body } = await reserve(h, who.address);
    const key = { "X-Renter-Key": body.renterKey };
    const r402 = await h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: key });
    const s = await signFor(r402, who.keyB64, algod.url);
    assert.equal(
      (await h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: { ...key, "PAYMENT-SIGNATURE": s.header } }))
        .status,
      202,
    );
    const lastValid = axferOf(s.payload).lastValid;
    for (const wrong of [
      { algodGenesis: ALGORAND_MAINNET_GENESIS_HASH, blockGenesis: ALGORAND_MAINNET_GENESIS_HASH },
      { algodGenesis: ALGORAND_TESTNET_GENESIS_HASH, blockGenesis: ALGORAND_MAINNET_GENESIS_HASH },
      { algodGenesis: ALGORAND_MAINNET_GENESIS_HASH, blockGenesis: ALGORAND_TESTNET_GENESIS_HASH },
    ]) {
      const { client } = network({ ...wrong, algodRound: lastValid + 10_000_000, indexerRound: lastValid + 10_000_000 });
      const rep = await new Reconciler(h.db, h.service, client, h.clock.now, h.log).runOnce();
      assert.deepEqual(rep.failed, []);
      assert.deepEqual(rep.stillUnknown, [s.txId]);
    }
    const v = (await (await h.request(`/rentals/${body.rentalId}`, { headers: key })).json()) as any;
    assert.equal(v.state, "UNKNOWN");
    assert.equal(v.payments[0].status, "unknown");
    // and the verified network with rounds past lastValid does prove absence
    const ok = network({ ...TESTNET_OK, algodRound: lastValid + 1, indexerRound: lastValid + 1 });
    const rep = await new Reconciler(h.db, h.service, ok.client, h.clock.now, h.log).runOnce();
    assert.deepEqual(rep.failed, [s.txId]);
  });
});

// ------------------------------------------------------------------ timestamps
async function heldWithGate(h: Harness) {
  const gate = deferred<void>();
  h.chain.autoConfirm = false;
  h.facilitator.settleImpl = async (_p, txId) => {
    await gate.promise;
    return { success: true, transaction: txId, network: NET };
  };
  const who = newKey();
  const { body } = await reserve(h, who.address);
  const key = { "X-Renter-Key": body.renterKey as string };
  const r402 = await h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: key });
  const s = await signFor(r402, who.keyB64, algod.url);
  return { gate, who, rentalId: body.rentalId as string, key, s, holdUntil: body.holdUntil as number };
}
const found = (h: Harness, s: { txId: string; payload: any }, roundTime: number, round = 1500) => {
  const a = axferOf(s.payload);
  h.chain.results.set(s.txId, {
    status: "found",
    tx: { txId: s.txId, confirmedRound: round, roundTime, sender: a.sender, receiver: a.receiver, assetId: a.assetId, amount: a.amount },
  });
};

describe("P1 settlement time = verified block timestamp", () => {
  test("block before holdUntil, facilitator answer after holdUntil → activates from block time", async () => {
    const h = makeHarness();
    const x = await heldWithGate(h);
    const blockTime = h.clock.t + 5;
    found(h, x.s, blockTime);
    const pending = h.request(`/rentals/${x.rentalId}/activate`, {
      method: "POST",
      headers: { ...x.key, "PAYMENT-SIGNATURE": x.s.header },
    });
    await new Promise((r) => setTimeout(r, 20));
    h.clock.advance(120); // server time is now past holdUntil
    x.gate.resolve();
    const res = await pending;
    const out = (await res.json()) as any;
    assert.equal(res.status, 200);
    assert.equal(out.rental.activatedAt, blockTime);
    assert.equal(out.rental.exclusiveUntil, blockTime + 300);
  });

  test("block exactly at holdUntil → refund due (strict boundary), no token", async () => {
    const h = makeHarness();
    const x = await heldWithGate(h);
    found(h, x.s, x.holdUntil);
    x.gate.resolve();
    const res = await h.request(`/rentals/${x.rentalId}/activate`, {
      method: "POST",
      headers: { ...x.key, "PAYMENT-SIGNATURE": x.s.header },
    });
    const out = (await res.json()) as any;
    assert.equal(res.status, 410);
    assert.equal(out.refund.status, "due");
    assert.equal(out.accessToken, undefined);
  });

  test("facilitator success, chain temporarily unavailable → 202, occupied; reconciler completes; one settle", async () => {
    const h = makeHarness();
    const x = await heldWithGate(h);
    x.gate.resolve();
    h.chain.fallback = { status: "error", reason: "indexer 503" };
    const send = () =>
      h.request(`/rentals/${x.rentalId}/activate`, { method: "POST", headers: { ...x.key, "PAYMENT-SIGNATURE": x.s.header } });
    const first = await send();
    assert.equal(first.status, 202);
    assert.equal((await reserve(h, newKey().address, "agent-b")).res.status, 409); // still occupied
    const row = h.db.prepare("SELECT status, facilitator_settled_at, chain_verified_at FROM payment_events").get() as any;
    assert.equal(row.status, "unknown");
    assert.ok(row.facilitator_settled_at);
    assert.equal(row.chain_verified_at, null);
    assert.equal((await send()).status, 202);
    // indexer lag: verified network, not found, lastValid not passed → still unknown
    h.chain.results.set(x.s.txId, { status: "not_found", nodeRound: 1001, indexerRound: 1001 });
    assert.deepEqual((await h.reconciler.runOnce()).stillUnknown, [x.s.txId]);
    // eventually confirmed
    found(h, x.s, h.clock.t + 3);
    assert.deepEqual((await h.reconciler.runOnce()).confirmed, [x.s.txId]);
    const res = await send();
    assert.equal(res.status, 200);
    assert.ok(((await res.json()) as any).accessToken);
    assert.equal(decodePaymentResponseHeader(res.headers.get("PAYMENT-RESPONSE") as string).transaction, x.s.txId);
    assert.equal(h.facilitator.settleCalls.length, 1);
  });

  test("facilitator success but verified chain proves absent after lastValid → discrepancy, not failed, still occupied", async () => {
    const h = makeHarness();
    const x = await heldWithGate(h);
    x.gate.resolve();
    h.chain.fallback = { status: "pending" };
    await h.request(`/rentals/${x.rentalId}/activate`, { method: "POST", headers: { ...x.key, "PAYMENT-SIGNATURE": x.s.header } });
    const lv = axferOf(x.s.payload).lastValid;
    h.chain.results.set(x.s.txId, { status: "not_found", nodeRound: lv + 1, indexerRound: lv + 1 });
    const rep = await h.reconciler.runOnce();
    assert.deepEqual(rep.failed, []);
    assert.deepEqual(rep.discrepancies, [x.s.txId]);
    assert.ok(h.log.lines.some((l) => l.includes("evidence.discrepancy")));
    const v = (await (await h.request(`/rentals/${x.rentalId}`, { headers: x.key })).json()) as any;
    assert.equal(v.state, "UNKNOWN");
    assert.equal((await reserve(h, newKey().address, "agent-b")).res.status, 409);
    assert.equal(h.facilitator.settleCalls.length, 1);
  });

  test("facilitator success but chain details disagree → unresolved, never activated", async () => {
    const h = makeHarness();
    const x = await heldWithGate(h);
    const a = axferOf(x.s.payload);
    h.chain.results.set(x.s.txId, {
      status: "found",
      tx: {
        txId: x.s.txId,
        confirmedRound: 1,
        roundTime: h.clock.t,
        sender: a.sender,
        receiver: a.receiver,
        assetId: a.assetId,
        amount: 1n,
      },
    });
    x.gate.resolve();
    const res = await h.request(`/rentals/${x.rentalId}/activate`, {
      method: "POST",
      headers: { ...x.key, "PAYMENT-SIGNATURE": x.s.header },
    });
    assert.equal(res.status, 202);
    assert.ok(h.log.lines.some((l) => l.includes("evidence.discrepancy")));
    assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM access_tokens").get()!.n, 0);
  });

  test("renewal uses block time: block before expiry, facilitator answer after expiry → applied", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const until = r.body.rental.exclusiveUntil as number;
    h.clock.advance(240); // 60 s left (> renew safety 45 s)
    const { quote, r402 } = await quoteRenewal(h, r.rentalId, r.key);
    const s = await signFor(r402, r.who.keyB64, algod.url);
    const gate = deferred<void>();
    h.chain.autoConfirm = false;
    h.facilitator.settleImpl = async (_p, txId) => {
      await gate.promise;
      return { success: true, transaction: txId, network: NET };
    };
    found(h, s, h.clock.t + 4);
    const pending = h.request(`/renewals/${quote.renewalId}/pay`, { method: "POST", headers: { ...r.key, "PAYMENT-SIGNATURE": s.header } });
    await new Promise((res) => setTimeout(res, 20));
    h.clock.advance(70); // server time past the old expiry
    gate.resolve();
    const res = await pending;
    const out = (await res.json()) as any;
    assert.equal(res.status, 200);
    assert.deepEqual(out.renewal, { renewalId: quote.renewalId, state: "APPLIED", previousUntil: until, newUntil: until + 300 });
  });
});

// ------------------------------------------------------------------ PAYMENT-RESPONSE replay
describe("P2 PAYMENT-RESPONSE preserved on idempotent retries", () => {
  test("activation: original response lost, same payment retried → same header, one settle", async () => {
    const h = makeHarness();
    const who = newKey();
    const { body } = await reserve(h, who.address);
    const key = { "X-Renter-Key": body.renterKey };
    const r402 = await h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: key });
    const s = await signFor(r402, who.keyB64, algod.url);
    const send = () =>
      h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: { ...key, "PAYMENT-SIGNATURE": s.header } });
    const first = await send(); // "lost" by the client
    const retry = await send();
    assert.equal(retry.status, 200);
    assert.ok(first.headers.get("PAYMENT-RESPONSE"));
    assert.equal(retry.headers.get("PAYMENT-RESPONSE"), first.headers.get("PAYMENT-RESPONSE"));
    assert.equal(h.facilitator.settleCalls.length, 1);
  });

  test("renewal: original response lost, same payment retried → same header, one settle", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const { quote, r402 } = await quoteRenewal(h, r.rentalId, r.key);
    const s = await signFor(r402, r.who.keyB64, algod.url);
    const send = () =>
      h.request(`/renewals/${quote.renewalId}/pay`, { method: "POST", headers: { ...r.key, "PAYMENT-SIGNATURE": s.header } });
    const first = await send();
    const retry = await send();
    assert.equal(retry.status, 200);
    assert.ok(first.headers.get("PAYMENT-RESPONSE"));
    assert.equal(retry.headers.get("PAYMENT-RESPONSE"), first.headers.get("PAYMENT-RESPONSE"));
    assert.equal(h.facilitator.settleCalls.length, 2); // activation + renewal, each once
  });

  test("signed payment payloads are no longer retained", async () => {
    const h = makeHarness();
    await activeRental(h, algod.url);
    const row = h.db.prepare("SELECT payment_payload, settle_response FROM payment_events").get() as any;
    assert.equal(row.payment_payload, "");
    assert.deepEqual(Object.keys(JSON.parse(row.settle_response)).sort(), ["network", "success", "transaction"]);
  });
});

// ------------------------------------------------------------------ renewal TX_FAILED
describe("P2 renewal TX_FAILED", () => {
  test("failed renewal txid → 409 TX_FAILED, never re-settled; a fresh signature pays the quote", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const { quote, r402 } = await quoteRenewal(h, r.rentalId, r.key);
    h.facilitator.settleImpl = async () => {
      throw new Error("timeout");
    };
    const s1 = await signFor(r402, r.who.keyB64, algod.url);
    const pay = (hdr: string) =>
      h.request(`/renewals/${quote.renewalId}/pay`, { method: "POST", headers: { ...r.key, "PAYMENT-SIGNATURE": hdr } });
    assert.equal((await pay(s1.header)).status, 202);
    const lv = axferOf(s1.payload).lastValid;
    h.chain.results.set(s1.txId, { status: "not_found", nodeRound: lv + 1, indexerRound: lv + 1 });
    assert.deepEqual((await h.reconciler.runOnce()).failed, [s1.txId]);
    const again = await pay(s1.header);
    assert.equal(again.status, 409);
    assert.equal(((await again.json()) as any).error, "TX_FAILED");
    assert.equal(h.facilitator.settleCalls.length, 2); // activation + the failed renewal attempt
    h.facilitator.settleImpl = async (_p, txId) => ({ success: true, transaction: txId, network: NET });
    const s2 = await signFor(r402, r.who.keyB64, algod.url, (q) => ({ ...q, maxTimeoutSeconds: 61 }));
    s2.payload.accepted = decodePaymentRequiredHeader(r402.headers.get("PAYMENT-REQUIRED") as string).accepts[0];
    const ok = await pay(encodePaymentSignatureHeader(s2.payload));
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as any).renewal.state, "APPLIED");
    const v = (await (await h.request(`/rentals/${r.rentalId}`, { headers: r.key })).json()) as any;
    assert.deepEqual(
      v.payments.map((p: any) => [p.kind, p.status]),
      [
        ["activation", "confirmed"],
        ["renewal", "failed"],
        ["renewal", "confirmed"],
      ],
    );
    assert.equal(v.exclusiveUntil, r.body.rental.exclusiveUntil + 300);
  });
});

// ------------------------------------------------------------------ non-exclusive availability
describe("P2 non-exclusive availability", () => {
  const catalog = (payTo: string): Resource[] => [
    {
      resourceId: "lic-seat-01",
      type: "license-seat",
      title: "Shared seat",
      exclusive: false,
      available: true,
      pricing: [{ durationSec: 300, amount: "10000" }],
      asset: { network: ALGORAND_TESTNET, asaId: USDC_TESTNET_ASA, decimals: 6 },
      payTo,
      holdSec: 90,
      refundPolicy: "none",
      operations: ["use"],
    },
  ];
  test("another rental does not make a non-exclusive resource unavailable", async () => {
    const h = makeHarness({ catalog });
    const post = (payer: string, k: string) =>
      h.request("/rentals", {
        method: "POST",
        headers: { "content-type": "application/json", "X-Renter-Key": newRenterKey() },
        body: JSON.stringify({ resourceId: "lic-seat-01", durationSec: 300, payer, idempotencyKey: k }),
      });
    assert.equal((await post(newKey().address, "a")).status, 201);
    assert.equal((await post(newKey().address, "b")).status, 201);
    const r = (await (await h.request("/resources/lic-seat-01")).json()) as any;
    assert.equal(r.available, true);
    assert.equal(r.occupiedUntil, null);
  });
});
