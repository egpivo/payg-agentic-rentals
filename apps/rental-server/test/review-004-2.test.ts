// Regression tests for Task 004.2: consistent indexer absence evidence, and a pending renewal
// versus lazy expiry. All network access is mocked; no sleeps: barriers only.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ALGORAND_MAINNET_GENESIS_HASH, ALGORAND_TESTNET_GENESIS_HASH } from "@x402/avm";
import { AlgorandChainClient, type TxLookup } from "../src/chain.ts";
import { Reconciler } from "../src/reconciler.ts";
import {
  activeRental,
  axferOf,
  deferred,
  type Harness,
  INTROSPECT_SECRET,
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

const NET = "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe";
const G = ALGORAND_TESTNET_GENESIS_HASH;

// ------------------------------------------------------------------ stub algod + indexer
type Reply = { status: number; body: unknown } | "timeout";
interface Net {
  algodGenesis?: unknown;
  algodRound?: number;
  healthRound?: number;
  health?: Record<string, unknown>;
  blockGenesis?: unknown;
  search?: Reply;
  pending?: Reply;
}
function chainFor(o: Net) {
  const healthRound = o.healthRound ?? 2000;
  const calls: string[] = [];
  const route = (u: URL): Reply => {
    const p = `${u.host}${u.pathname}`;
    if (p === "algod.test/v2/transactions/params")
      return { status: 200, body: { "genesis-hash": o.algodGenesis ?? G, "last-round": o.algodRound ?? 2000 } };
    if (p === "idx.test/health")
      return { status: 200, body: { round: healthRound, "is-migrating": false, "db-available": true, ...o.health } };
    if (p === `idx.test/v2/blocks/${healthRound}`)
      return { status: 200, body: { round: healthRound, "genesis-hash": o.blockGenesis ?? G } };
    if (p === "idx.test/v2/transactions") return o.search ?? { status: 200, body: { "current-round": healthRound, transactions: [] } };
    if (p.startsWith("algod.test/v2/transactions/pending/")) return o.pending ?? { status: 404, body: { message: "not found" } };
    return { status: 404, body: {} };
  };
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    calls.push(`${u.host}${u.pathname}${u.search}`);
    const r = route(u);
    if (r === "timeout") {
      // Never answers; the client's AbortSignal.timeout ends it.
      return await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
      });
    }
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return { client: new AlgorandChainClient("http://algod.test", "http://idx.test", G, f, 50), calls };
}

const LAST_VALID = 1990;
const axferJson = (txId: string, over: Record<string, unknown> = {}) => ({
  id: txId,
  "tx-type": "axfer",
  "confirmed-round": 1985,
  "round-time": 1_800_000_100,
  sender: "SENDER",
  "genesis-hash": G,
  "asset-transfer-transaction": { receiver: "RECV", "asset-id": 10458941, amount: 10000 },
  ...over,
});
const search = (currentRound: unknown, transactions: unknown): Reply => ({
  status: 200,
  body: {
    ...(currentRound === undefined ? {} : { "current-round": currentRound }),
    ...(transactions === undefined ? {} : { transactions }),
  },
});
const absent = (r: TxLookup) => r.status === "not_found" && r.nodeRound > LAST_VALID && r.indexerRound > LAST_VALID; // == domain isDefinitivelyAbsent

describe("P1-A indexer absence evidence = one transaction-search observation", () => {
  test("1. found with valid evidence: block timestamp and full fields returned", async () => {
    const { client, calls } = chainFor({ search: search(2000, [axferJson("TXA")]) });
    const r = await client.lookup("TXA");
    assert.deepEqual(r, {
      status: "found",
      tx: {
        txId: "TXA",
        confirmedRound: 1985,
        roundTime: 1_800_000_100,
        sender: "SENDER",
        receiver: "RECV",
        assetId: "10458941",
        amount: 10000n,
      },
    });
    assert.ok(calls.includes("idx.test/v2/transactions?txid=TXA"));
  });

  test("found but a different txid in the result → error", async () => {
    const r = await chainFor({ search: search(2000, [axferJson("OTHER")]) }).client.lookup("TXA");
    assert.equal(r.status, "error");
  });

  test("2. empty list with current-round > lastValid → not_found using THAT round", async () => {
    const r = await chainFor({ healthRound: 5000, search: search(LAST_VALID + 1, []) }).client.lookup("TXA");
    assert.deepEqual(r, { status: "not_found", nodeRound: 2000, indexerRound: LAST_VALID + 1 });
    assert.equal(absent(r), true);
  });

  test("3. empty list with current-round === lastValid → not definitive", async () => {
    const r = await chainFor({ healthRound: 5000, search: search(LAST_VALID, []) }).client.lookup("TXA");
    assert.equal(absent(r), false);
  });

  test("4. empty list with current-round < lastValid → not definitive", async () => {
    const r = await chainFor({ healthRound: 5000, search: search(LAST_VALID - 50, []) }).client.lookup("TXA");
    assert.equal(absent(r), false);
  });

  const uncertain: [string, Net, RegExp][] = [
    ["5. missing current-round", { search: search(undefined, []) }, /indexer_current_round_missing/],
    ["6. malformed current-round (string)", { search: search("2000", []) }, /indexer_current_round_missing/],
    ["6b. malformed current-round (negative)", { search: search(-1, []) }, /indexer_current_round_missing/],
    ["7. missing transaction list", { search: search(2000, undefined) }, /indexer_transactions_missing/],
    ["7b. transaction list not an array", { search: search(2000, {}) }, /indexer_transactions_missing/],
    ["more than one result", { search: search(2000, [axferJson("TXA"), axferJson("TXA")]) }, /indexer_multiple_results/],
    ["8. HTTP 404", { search: { status: 404, body: { message: "no" } } }, /indexer_search_404/],
    ["8b. HTTP 500", { search: { status: 500, body: {} } }, /indexer_search_500/],
    ["8c. non-JSON 200", { search: { status: 200, body: null } }, /indexer_current_round_missing/],
    ["9. network timeout", { search: "timeout" }, /abort|timeout/i],
    ["10. wrong network (indexer)", { blockGenesis: ALGORAND_MAINNET_GENESIS_HASH }, /indexer_wrong_network/],
    ["10b. wrong network (algod)", { algodGenesis: ALGORAND_MAINNET_GENESIS_HASH }, /algod_wrong_network/],
    ["11. indexer migrating", { health: { "is-migrating": true } }, /indexer_migrating/],
    ["11b. indexer database unavailable", { health: { "db-available": false } }, /indexer_db_unavailable/],
    ["11c. indexer health fields missing", { health: { "is-migrating": undefined } }, /indexer_migrating/],
    ["algod pending lookup fails", { pending: { status: 503, body: {} } }, /algod_pending_503/],
  ];
  for (const [name, cfg, reason] of uncertain) {
    test(`${name} → error, never not_found`, async () => {
      const r = await chainFor({ algodRound: 9000, healthRound: 9000, ...cfg }).client.lookup("TXA");
      assert.equal(r.status, "error");
      assert.match((r as any).reason, reason);
    });
  }

  test("algod still knows the tx (pending) → pending, not absent", async () => {
    const r = await chainFor({ pending: { status: 200, body: {} } }).client.lookup("TXA");
    assert.deepEqual(r, { status: "pending" });
  });
});

// ------------------------------------------------------------------ service-level absence
async function unknownActivation(h: Harness) {
  const who = newKey();
  const { body } = await reserve(h, who.address);
  const key = { "X-Renter-Key": body.renterKey as string };
  const r402 = await h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: key });
  const s = await signFor(r402, who.keyB64, algod.url);
  return { rentalId: body.rentalId as string, key, s, lastValid: axferOf(s.payload).lastValid };
}

describe("P1-A reconciler with the real chain client (mocked HTTP)", () => {
  test("12. facilitator success followed by incomplete indexer evidence → stays unknown and occupied", async () => {
    const h = makeHarness();
    h.chain.autoConfirm = false;
    h.chain.fallback = { status: "error", reason: "indexer down" };
    const x = await unknownActivation(h);
    const res = await h.request(`/rentals/${x.rentalId}/activate`, {
      method: "POST",
      headers: { ...x.key, "PAYMENT-SIGNATURE": x.s.header },
    });
    assert.equal(res.status, 202);
    for (const cfg of [{ search: search(undefined, []) }, { search: search(x.lastValid + 5, undefined) }, { search: "timeout" as const }]) {
      const { client } = chainFor({ algodRound: x.lastValid + 5, healthRound: x.lastValid + 5, ...cfg });
      const rep = await new Reconciler(h.db, h.service, client, h.clock.now, h.log).runOnce();
      assert.deepEqual(rep.failed, []);
      assert.deepEqual(rep.confirmed, []);
    }
    const v = (await (await h.request(`/rentals/${x.rentalId}`, { headers: x.key })).json()) as any;
    assert.equal(v.state, "UNKNOWN");
    assert.equal((await reserve(h, newKey().address, "agent-b")).res.status, 409);
    assert.equal(h.facilitator.settleCalls.length, 1);
  });

  test("13. confirmed tx: a stale backend (health ahead, search behind) never makes it failed", async () => {
    const h = makeHarness();
    h.facilitator.settleImpl = async () => {
      throw new Error("timeout");
    };
    const x = await unknownActivation(h);
    assert.equal(
      (await h.request(`/rentals/${x.rentalId}/activate`, { method: "POST", headers: { ...x.key, "PAYMENT-SIGNATURE": x.s.header } }))
        .status,
      202,
    );
    const a = axferOf(x.s.payload);
    // Backend A (health/identity) is far past lastValid; backend B (search) is behind and has not
    // indexed the tx yet: its empty answer is at a round <= lastValid → not definitive.
    for (const behind of [x.lastValid - 3, x.lastValid]) {
      const { client } = chainFor({ algodRound: x.lastValid + 100, healthRound: x.lastValid + 100, search: search(behind, []) });
      const rep = await new Reconciler(h.db, h.service, client, h.clock.now, h.log).runOnce();
      assert.deepEqual(rep.failed, []);
      assert.deepEqual(rep.stillUnknown, [x.s.txId]);
    }
    // The caught-up backend returns the confirmed tx → confirmed, never failed.
    const tx = {
      id: x.s.txId,
      "tx-type": "axfer",
      "confirmed-round": x.lastValid - 5,
      "round-time": h.clock.t + 2,
      sender: a.sender,
      "genesis-hash": G,
      "asset-transfer-transaction": { receiver: a.receiver, "asset-id": Number(a.assetId), amount: Number(a.amount) },
    };
    const { client } = chainFor({ algodRound: x.lastValid + 100, healthRound: x.lastValid + 100, search: search(x.lastValid + 100, [tx]) });
    const rep = await new Reconciler(h.db, h.service, client, h.clock.now, h.log).runOnce();
    assert.deepEqual(rep.confirmed, [x.s.txId]);
    const v = (await (await h.request(`/rentals/${x.rentalId}`, { headers: x.key })).json()) as any;
    assert.equal(v.state, "ACTIVE");
    assert.equal(v.payments[0].settledAt, h.clock.t + 2);
    assert.equal(h.facilitator.settleCalls.length, 1);
  });
});

// ------------------------------------------------------------------ pending renewal vs lazy expiry
const introspect = (h: Harness, token: string) =>
  h.request("/internal/introspect", json({ token, resourceId: "dev-scope-01" }, { "X-Introspect-Secret": INTROSPECT_SECRET }));

/** Active rental + a renewal whose settle call is in flight and held by a barrier. */
async function pendingRenewal(h: Harness, facilitator: "success" | "unknown" = "success") {
  const r = await activeRental(h, algod.url);
  const until = r.body.rental.exclusiveUntil as number;
  h.clock.advance(240); // 60 s before expiry
  const { quote, r402 } = await quoteRenewal(h, r.rentalId, r.key);
  const s = await signFor(r402, r.who.keyB64, algod.url);
  const started = deferred<void>();
  const gate = deferred<void>();
  h.chain.autoConfirm = false;
  h.chain.fallback = { status: "error", reason: "indexer lagging" };
  h.facilitator.settleImpl = async (_p, txId) => {
    started.resolve();
    await gate.promise;
    if (facilitator === "unknown") throw new Error("facilitator timeout");
    return { success: true, transaction: txId, network: NET };
  };
  const pay = h.request(`/renewals/${quote.renewalId}/pay`, { method: "POST", headers: { ...r.key, "PAYMENT-SIGNATURE": s.header } });
  await started.promise; // renewal is SETTLING now
  return { r, until, quote, s, gate, pay };
}
const found = (h: Harness, s: { txId: string; payload: any }, roundTime: number) => {
  const a = axferOf(s.payload);
  h.chain.results.set(s.txId, {
    status: "found",
    tx: { txId: s.txId, confirmedRound: 1500, roundTime, sender: a.sender, receiver: a.receiver, assetId: a.assetId, amount: a.amount },
  });
};
const view = async (h: Harness, rentalId: string, key: Record<string, string>) =>
  (await (await h.request(`/rentals/${rentalId}`, { headers: key })).json()) as any;
const resourceAvailable = async (h: Harness) => ((await (await h.request("/resources/dev-scope-01")).json()) as any).available;

/** Past the original expiry with the renewal unresolved: occupied, not ended, no device access. */
async function assertHeldButNoAccess(h: Harness, p: Awaited<ReturnType<typeof pendingRenewal>>) {
  const v = await view(h, p.r.rentalId, p.r.key);
  assert.equal(v.state, "ACTIVE");
  assert.equal(v.endedAt, null);
  assert.equal(v.exclusiveUntil, p.until);
  const i = (await (await introspect(h, p.r.accessToken)).json()) as any;
  assert.equal(i.active, false);
  assert.equal(i.reason, "expired");
  assert.equal(h.db.prepare("SELECT revoked_at FROM access_tokens WHERE rental_id = ?").get(p.r.rentalId)!.revoked_at, null);
  assert.equal(await resourceAvailable(h), false);
  const competing = await reserve(h, newKey().address, "agent-b");
  assert.equal(competing.res.status, 409);
  assert.equal(competing.body.error, "OCCUPIED");
}
const renewalSettles = (h: Harness, txId: string) => h.facilitator.settleCalls.filter((t) => t === txId).length;

describe("P1-B pending renewal versus lazy expiry", () => {
  test("Test 1: pending renewal survives lazy expiry; block time before expiry → APPLIED, same token works", async () => {
    const h = makeHarness();
    const p = await pendingRenewal(h);
    h.clock.advance(70); // past the original expiry while settle is in flight (SETTLING)
    await assertHeldButNoAccess(h, p);
    // facilitator answers; chain not visible yet → 202, renewal UNKNOWN; still held, still no access
    p.gate.resolve();
    assert.equal((await p.pay).status, 202);
    await assertHeldButNoAccess(h, p);
    // reconciliation finds the tx confirmed BEFORE the original expiry
    found(h, p.s, p.until - 2);
    assert.deepEqual((await h.reconciler.runOnce()).confirmed, [p.s.txId]);
    const v = await view(h, p.r.rentalId, p.r.key);
    assert.equal(v.state, "ACTIVE");
    assert.equal(v.exclusiveUntil, p.until + 300);
    const rn = v.payments.find((x: any) => x.kind === "renewal");
    assert.deepEqual([rn.status, rn.previousUntil, rn.newUntil], ["confirmed", p.until, p.until + 300]);
    const i = (await (await introspect(h, p.r.accessToken)).json()) as any;
    assert.equal(i.active, true);
    assert.equal(i.exclusiveUntil, p.until + 300);
    assert.equal((await reserve(h, newKey().address, "agent-c")).res.status, 409);
    assert.equal(renewalSettles(h, p.s.txId), 1);
  });

  for (const [name, offset] of [
    ["Test 2: block time exactly at the original expiry", 0],
    ["Test 3: block time after the original expiry", 5],
  ] as const) {
    test(`${name} → REFUND_DUE, rental ended, token revoked, resource released`, async () => {
      const h = makeHarness();
      const p = await pendingRenewal(h);
      h.clock.advance(70);
      found(h, p.s, p.until + offset);
      p.gate.resolve();
      const res = await p.pay; // chain evidence is available in the request path
      assert.equal(res.status, 409);
      const out = (await res.json()) as any;
      assert.equal(out.error, "NOT_ACTIVE");
      assert.equal(out.refund.status, "due");
      const v = await view(h, p.r.rentalId, p.r.key);
      assert.equal(v.state, "ENDED");
      assert.equal(v.endReason, "expired");
      assert.equal(v.endedAt, p.until);
      assert.equal(v.exclusiveUntil, p.until);
      assert.ok(h.db.prepare("SELECT revoked_at FROM access_tokens WHERE rental_id = ?").get(p.r.rentalId)!.revoked_at);
      assert.equal(((await (await introspect(h, p.r.accessToken)).json()) as any).active, false);
      assert.equal(await resourceAvailable(h), true);
      assert.equal((await reserve(h, newKey().address, "agent-b")).res.status, 201);
      assert.equal(renewalSettles(h, p.s.txId), 1);
    });
  }

  test("Test 3b: late block time found by the reconciler → REFUND_DUE and release", async () => {
    const h = makeHarness();
    const p = await pendingRenewal(h);
    p.gate.resolve();
    assert.equal((await p.pay).status, 202);
    h.clock.advance(70);
    found(h, p.s, p.until + 1);
    assert.deepEqual((await h.reconciler.runOnce()).confirmed, [p.s.txId]);
    const v = await view(h, p.r.rentalId, p.r.key);
    assert.equal(v.state, "ENDED");
    assert.equal(v.payments.find((x: any) => x.kind === "renewal").status, "refund_due");
    assert.equal(await resourceAvailable(h), true);
  });

  test("Test 4: renewal definitively fails → normal expiry, token revoked, resource available", async () => {
    const h = makeHarness();
    const p = await pendingRenewal(h, "unknown"); // settle outcome unknown (no facilitator success)
    p.gate.resolve();
    assert.equal((await p.pay).status, 202);
    h.clock.advance(70);
    await assertHeldButNoAccess(h, p);
    const lv = axferOf(p.s.payload).lastValid;
    h.chain.results.set(p.s.txId, { status: "not_found", nodeRound: lv + 1, indexerRound: lv + 1 });
    assert.deepEqual((await h.reconciler.runOnce()).failed, [p.s.txId]);
    const v = await view(h, p.r.rentalId, p.r.key);
    assert.equal(v.state, "ENDED");
    assert.equal(v.endReason, "expired");
    assert.equal(v.endedAt, p.until);
    assert.ok(h.db.prepare("SELECT revoked_at FROM access_tokens WHERE rental_id = ?").get(p.r.rentalId)!.revoked_at);
    assert.equal(await resourceAvailable(h), true);
    assert.equal((await reserve(h, newKey().address, "agent-b")).res.status, 201);
  });

  test("Test 4b: renewal fails before the original expiry → rental stays ACTIVE until it", async () => {
    const h = makeHarness();
    const p = await pendingRenewal(h, "unknown");
    p.gate.resolve();
    assert.equal((await p.pay).status, 202);
    const lv = axferOf(p.s.payload).lastValid;
    h.chain.results.set(p.s.txId, { status: "not_found", nodeRound: lv + 1, indexerRound: lv + 1 });
    assert.deepEqual((await h.reconciler.runOnce()).failed, [p.s.txId]);
    assert.equal((await view(h, p.r.rentalId, p.r.key)).state, "ACTIVE");
    assert.equal(((await (await introspect(h, p.r.accessToken)).json()) as any).active, true);
    h.clock.advance(60);
    assert.equal((await view(h, p.r.rentalId, p.r.key)).state, "ENDED");
  });

  test("Test 5: release during an unresolved renewal → 409 RENEWAL_IN_PROGRESS, nothing changes", async () => {
    const h = makeHarness();
    const p = await pendingRenewal(h);
    h.clock.advance(70);
    const snapshot = () => [
      h.db.prepare("SELECT * FROM rentals").all(),
      h.db.prepare("SELECT * FROM access_tokens").all(),
      h.db.prepare("SELECT * FROM releases").all(),
    ];
    const before = JSON.stringify(snapshot());
    const rel = await h.request(`/rentals/${p.r.rentalId}/release`, { method: "POST", headers: p.r.key });
    assert.equal(rel.status, 409);
    assert.equal(((await rel.json()) as any).error, "RENEWAL_IN_PROGRESS");
    assert.equal(JSON.stringify(snapshot()), before);
    // after resolution, release works normally
    found(h, p.s, p.until - 1);
    p.gate.resolve();
    assert.equal((await p.pay).status, 200);
    const ok = await h.request(`/rentals/${p.r.rentalId}/release`, { method: "POST", headers: p.r.key });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as any).endReason, "released");
  });

  test("Test 6: without an unresolved renewal, a rental expires normally", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const until = r.body.rental.exclusiveUntil as number;
    // a quoted-but-unpaid renewal does not defer expiry
    await quoteRenewal(h, r.rentalId, r.key);
    h.clock.advance(300);
    const v = await view(h, r.rentalId, r.key);
    assert.equal(v.state, "ENDED");
    assert.equal(v.endedAt, until);
    assert.ok(h.db.prepare("SELECT revoked_at FROM access_tokens WHERE rental_id = ?").get(r.rentalId)!.revoked_at);
    assert.equal(await resourceAvailable(h), true);
    assert.equal((await reserve(h, newKey().address, "agent-b")).res.status, 201);
  });
});
