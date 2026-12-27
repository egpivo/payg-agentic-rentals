// Task 015 CF-3 exit criterion "D2 topology E2E in Miniflare" (design §5.2): the Workers port of the
// Gate D2 storyline (apps/e2e/src/storyline.ts `storyline`, config/demo/d2-topology.json) on the
// real CF-3 layout, one tenant:
//   customer (tenantConfinedFetch) -> payg-router -> payg-composite: CompositeDO A (media-campaign)
//     A -> router -> CompositeDO B (event-production) -> router -> ProviderDO venue / av / livestream
//     A -> router -> ProviderDO ads
//   every payment -> FACILITATOR RPC -> MockFacilitatorDO; operations -> A's access gateway -> B ->
//   device scripts -> DeviceDO -> ProviderInternal (live introspection).
// The customer is this test (the remote MCP is CF-4): it signs with a throwaway Ed25519 key
// generated per run (never funded) through the stock x402 client. MOCK only. State is read through
// the test-build-only dumpTables() RPC instead of SQLite files.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import topo from "../../../config/demo/d2-topology.json" with { type: "json" };
import { newKey, newRenterKey, signFor, startMockAlgod } from "../../rental-server/test/helpers.ts";
import { type Cf3, P, startCf3, TENANT_A, until } from "./fixtures/cf3-harness.ts";
import { A_ID, compositeView, levelStates, providerRental, tree } from "./fixtures/cf3-tree.ts";

const cust = topo.customer;
const A = P(TENANT_A, A_ID);

let cf: Cf3;
let algod: Awaited<ReturnType<typeof startMockAlgod>>;
before(async () => {
  cf = await startCf3({ alarmVars: { RECONCILE_INTERVAL_MS: String(topo.reconcileIntervalMs) } });
  algod = await startMockAlgod();
});
after(async () => {
  algod?.close();
  await cf?.close();
});

const send = (url: string, init: RequestInit = {}) => cf.asTenant(TENANT_A, url, init);
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  send(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const operate = (token: string, operation: string) =>
  post(`${A}/device/${cust.resourceId}/operations`, { operation }, { Authorization: `Bearer ${token}` });

const allActive = (ls: Awaited<ReturnType<typeof levelStates>>) =>
  ls.length === 6 && ls.every((l) => l.providerState === "ACTIVE" && (l.compositeState ?? "ACTIVE") === "ACTIVE");
const allReleased = (ls: Awaited<ReturnType<typeof levelStates>>) =>
  ls.length === 6 && ls.every((l) => l.providerState === "ENDED" && l.obligations.every((o: any) => o.state === "done"));

/** Reserve campaign-01 at A and pay it; returns the rental, the payment and the (first) response. */
async function reserveAndPay(who: ReturnType<typeof newKey>, renterKey: string, requestId: string) {
  const r = await post(
    `${A}/rentals`,
    { resourceId: cust.resourceId, durationSec: cust.durationSec, payer: who.address, idempotencyKey: requestId },
    { "X-Renter-Key": renterKey, "X-Agent-Ref": "cf3-customer" },
  );
  assert.equal(r.status, 201, await r.clone().text());
  const rentalId = ((await r.json()) as any).rentalId as string;
  const r402 = await send(`${A}/rentals/${rentalId}/activate`, { method: "POST", headers: { "X-Renter-Key": renterKey } });
  assert.equal(r402.status, 402);
  const pr = decodePaymentRequiredHeader(r402.headers.get("PAYMENT-REQUIRED")!);
  assert.equal(pr.resource?.url, `${A}/rentals/${rentalId}/activate`, "the 402 names A's canonical URL");
  const signed = await signFor(r402, who.keyB64, algod.url);
  return { rentalId, signed };
}

/** Pay (or re-present the same payment) until A answers 200 ACTIVE. Never re-signs. */
async function activateUntilActive(rentalId: string, renterKey: string, header: string) {
  return until("A ACTIVE", async () => {
    const res = await send(`${A}/rentals/${rentalId}/activate`, {
      method: "POST",
      headers: { "X-Renter-Key": renterKey, "PAYMENT-SIGNATURE": header },
    });
    const b = (await res.json()) as any;
    if (res.status === 200) return b;
    assert.equal(res.status, 202, JSON.stringify(b));
    return null;
  });
}

/** design §5.1 + storyline paymentsOf: one settlement, one first-time settle, one provider record per txId. */
async function paymentsOf(rentalIdA: string, customerTxId: string) {
  const ev = await cf.evidence(TENANT_A);
  const nodes = await tree(cf, TENANT_A, rentalIdA);
  const rows: { payer: string; payee: string; txId: string }[] = [];
  const check = (payer: string, payee: string, txId: string, dump: any, rentalId: string, intents: number) => {
    assert.equal(ev.settlements.filter((s: any) => s.txId === txId).length, 1, `${payer}->${payee}: ledger settlements`);
    assert.equal(
      ev.calls.filter((c: any) => c.kind === "settle" && c.txId === txId && c.ok && !c.replay).length,
      1,
      `${payer}->${payee}: settle`,
    );
    const prov = providerRental(dump, rentalId)!;
    const recs = prov.payments.filter((p) => p.txId === txId);
    assert.equal(recs.length, 1, `${payer}->${payee}: provider records`);
    assert.equal(recs[0].status, "confirmed", `${payer}->${payee}: provider status`);
    assert.equal(intents, 1, `${payer}->${payee}: one authorization/signature (payment intent)`);
    rows.push({ payer, payee, txId });
  };
  check("customer", A_ID, customerTxId, nodes[0].dump, rentalIdA, 1);
  for (const parent of nodes.filter((n) => n.level !== "primitive")) {
    for (const l of parent.view!.links) {
      const child = nodes.find((n) => n.rentalId === l.componentRentalId)!;
      assert.ok(l.paymentTxId, `${parent.id}/${l.role}: payment txId`);
      const intents = parent.view!.events.filter((e) => e.event === "component.payment_intent" && e.detail?.role === l.role).length;
      check(parent.id, child.id, l.paymentTxId!, child.dump, child.rentalId, intents);
    }
  }
  assert.equal(new Set(rows.map((r) => r.txId)).size, rows.length, "no duplicate txId across the tree");
  return rows;
}

/** storyline releaseEvidence: each release obligation persisted before executed, done, acknowledged. */
async function releaseEvidence(rentalIdA: string, allowExpired = false) {
  const nodes = await tree(cf, TENANT_A, rentalIdA);
  const out: unknown[] = [];
  for (const parent of nodes.filter((n) => n.level !== "primitive")) {
    const v = parent.view!;
    for (const o of v.obligations.filter((x: any) => x.kind === "release_component")) {
      const link = v.links.find((l) => l.key === o.target)!;
      assert.ok(link, `${parent.id}: obligation ${o.id} has a link`);
      const child = nodes.find((n) => n.rentalId === link.componentRentalId);
      const done = v.events.find((e) => e.event === "obligation.done" && e.detail?.obligation === o.id);
      const persisted = v.events.find((e) =>
        /^composite\.(ended|refund_owed|cancelled|degraded|recovery_resolved)|^component\.payment_refused|^composite\.(component_failed|preflight_failed)/.test(
          e.event,
        ),
      );
      assert.equal(o.state, "done", `${parent.id}/${link.role}: obligation done`);
      assert.ok(o.evidence, `${parent.id}/${link.role}: evidence`);
      assert.ok(persisted && done && persisted.id < done.id, `${parent.id}/${link.role}: persisted before executed`);
      const prov = child ? providerRental(child.dump, child.rentalId) : null;
      assert.ok(prov, `${parent.id}/${link.role}: provider record`);
      assert.ok(["ENDED", ...(allowExpired ? ["EXPIRED"] : [])].includes(prov!.state), `${link.role}: provider state ${prov!.state}`);
      if (String(o.evidence).startsWith("released:")) assert.ok(prov!.releaseRecorded, `${link.role}: provider release record`);
      out.push({ layer: parent.id, role: link.role, evidence: o.evidence });
    }
  }
  return out;
}

const forwardedCount = async (rentalIdA: string) =>
  (await tree(cf, TENANT_A, rentalIdA))
    .filter((n) => n.view)
    .reduce((k, n) => k + n.view!.events.filter((e) => e.event === "access.forwarded").length, 0);

describe("Task 015 CF-3: D2 topology storyline on Workers (Miniflare)", () => {
  const who = newKey();
  const renterKey = newRenterKey();
  let rentalId = "";
  let txId = "";
  let token = "";

  test("discover: A lists the composite resource with its recursive operations", async () => {
    const list = (await (await send(`${A}/resources`)).json()) as any[];
    const res = list.find((r) => r.resourceId === cust.resourceId);
    assert.ok(res, "A lists campaign-01");
    for (const op of cust.operations) assert.ok(res.operations.includes(op), `operation ${op}`);
    const one = await send(`${A}/resources/${cust.resourceId}`);
    assert.equal(one.status, 200);
    const manifest = await send(`${A}/resources/${cust.resourceId}/manifest`);
    assert.equal(manifest.status, 200);
  });

  test("reserve: A holds the customer rental and every level below holds its own (A, B, ads, venue, av, livestream)", async () => {
    const p = await reserveAndPay(who, renterKey, "cf3-storyline-0001");
    rentalId = p.rentalId;
    txId = p.signed.txId;
    const held = await levelStates(cf, TENANT_A, rentalId);
    assert.equal(held.length, 6, JSON.stringify(held));
    for (const l of held.filter((x) => x.level === "primitive")) assert.equal(l.providerState, "HELD", `${l.id} HELD`);
    // activate in the same test: A's customer hold is short (holdSec 25 - settleSafetySec 15).
    const b = await activateUntilActive(rentalId, renterKey, p.signed.header);
    assert.equal(b.rental.state, "ACTIVE");
    assert.equal(b.payment.txId, txId);
    assert.equal(b.composite.backing, "verified");
    token = b.accessToken;
    assert.ok(token, "A issues the customer token once");
  });

  test("activate: every level is ACTIVE behind one customer payment", async () => {
    const levels = await until("every level ACTIVE", async () => {
      const ls = await levelStates(cf, TENANT_A, rentalId);
      return allActive(ls) ? ls : null;
    });
    assert.deepEqual(levels.map((l) => l.level).sort(), ["A", "B", "primitive", "primitive", "primitive", "primitive"]);
  });

  test("view: MOCK evidence only (no explorer link, no confirmed round shown as chain evidence)", async () => {
    const v = (await (await send(`${A}/rentals/${rentalId}`, { headers: { "X-Renter-Key": renterKey } })).json()) as any;
    assert.equal(v.mode, "MOCK");
    assert.equal(v.state, "ACTIVE");
    assert.ok(v.payments.length >= 1);
    for (const p of v.payments) {
      assert.equal(p.evidenceSource, "mock");
      assert.equal(p.explorerUrl, null);
    }
    const comp = await send(`${A}/rentals/${rentalId}/composition`, { headers: { "X-Renter-Key": renterKey } });
    assert.equal(comp.status, 200, await comp.clone().text());
  });

  test("operate: A's token reaches every leaf device through A and B (live introspection at each leaf)", async () => {
    const nodes = await tree(cf, TENANT_A, rentalId);
    for (const op of cust.operations) {
      const r = await operate(token, op);
      const b = (await r.json()) as any;
      assert.equal(r.status, 200, `${op}: ${JSON.stringify(b)}`);
      const leafRole = op.split("/").at(-2)!;
      const leaf = nodes.find((n) => n.level === "primitive" && n.role === leafRole)!;
      assert.ok(JSON.stringify(b).includes(leaf.rentalId), `${op} executed for the leaf rental ${leaf.rentalId}`);
    }
  });

  test("operate: unknown roles/operations are refused at A or B and nothing is forwarded", async () => {
    const before = await forwardedCount(rentalId);
    for (const op of [
      "event/venue/power_on",
      "event/unknown/unlock",
      "unknown/publish",
      "ads/unlock",
      "event/venue",
      "venue/unlock",
      "unlock",
    ]) {
      const r = await operate(token, op);
      assert.notEqual(r.status, 200, `refused: ${op}`);
    }
    assert.equal(await forwardedCount(rentalId), before, "no refused operation was forwarded");
    assert.equal((await operate("not-a-token", cust.operations[0])).status, 403);
  });

  test("payments: six payments, each with one authorization, one signature, one settlement and one provider record", async () => {
    const rows = await paymentsOf(rentalId, txId);
    assert.equal(rows.length, 6, "customer->A, A->B, A->ads, B->venue, B->av, B->livestream");
    const ev = await cf.evidence(TENANT_A);
    assert.equal(ev.mode, "mock");
    assert.equal(ev.settlements.length, 6);
  });

  test("release: cascades A -> B -> primitives; every release obligation persisted, executed and acknowledged", async () => {
    const r = await send(`${A}/rentals/${rentalId}/release`, { method: "POST", headers: { "X-Renter-Key": renterKey } });
    assert.equal(r.status, 200, await r.clone().text());
    await until("release cascade", async () => allReleased(await levelStates(cf, TENANT_A, rentalId)), 30_000);
    const rel = await releaseEvidence(rentalId);
    assert.equal(rel.length, 5, "A: B + ads, B: venue + av + livestream");
    const denied = await operate(token, cust.operations[0]);
    assert.equal(denied.status, 403, "no access after release");
  });

  test("tree state lives in each instance's own DO; sealed secrets at rest; nothing left workerd", async () => {
    const dA = await cf.dump("composite", TENANT_A, A_ID);
    const v = compositeView(dA, rentalId)!;
    for (const l of v.links) assert.match(l.renterKey, /^enc:v1:/, "component renterKeys are sealed at rest");
    assert.match(String(dA.mock_payer[0].key_b64), /^enc:v1:/, "the MOCK payer key is sealed at rest");
    const dB = await cf.dump("composite", TENANT_A, "event-production");
    assert.notEqual(dB.mock_payer[0].key_b64, dA.mock_payer[0].key_b64);
    assert.deepEqual(cf.outbound, [], "no outbound request");
  });
});

describe("Task 015 CF-3: drill A, lost activation response (Workers)", () => {
  test("A activates behind a lost response; the same payment recovers ACTIVE (no re-sign), rotation recovers the token, the lost token is dead", async () => {
    const who = newKey();
    const renterKey = newRenterKey();
    const { rentalId, signed } = await reserveAndPay(who, renterKey, "cf3-drill-a-0001");
    // The paid activation is answered but the customer never sees it: keep only the token, as the
    // Node drill's lossy relay does, to prove it is invalidated.
    const lost = await activateUntilActive(rentalId, renterKey, signed.header);
    const droppedToken = lost.accessToken as string;
    assert.ok(droppedToken);
    await until("tree ACTIVE behind the lost response", async () => allActive(await levelStates(cf, TENANT_A, rentalId)));
    // Recovery: the same PAYMENT-SIGNATURE again -> ACTIVE, the same txId, no token, no second settlement.
    const again = await send(`${A}/rentals/${rentalId}/activate`, {
      method: "POST",
      headers: { "X-Renter-Key": renterKey, "PAYMENT-SIGNATURE": signed.header },
    });
    const ab = (await again.json()) as any;
    assert.equal(again.status, 200, JSON.stringify(ab));
    assert.equal(ab.rental.state, "ACTIVE");
    assert.equal(ab.payment.txId, signed.txId);
    assert.equal(ab.accessToken, undefined, "a replay never reissues the token");
    const rot = await send(`${A}/rentals/${rentalId}/access-token/rotate`, { method: "POST", headers: { "X-Renter-Key": renterKey } });
    assert.equal(rot.status, 200);
    const fresh = ((await rot.json()) as any).accessToken as string;
    assert.ok(fresh && fresh !== droppedToken);
    const old = await operate(droppedToken, cust.operations[0]);
    assert.equal(old.status, 403, "the lost token is rejected at A's access gateway");
    assert.equal((await operate(fresh, cust.operations[0])).status, 200, "usable with the rotated token");
    const rows = await paymentsOf(rentalId, signed.txId);
    assert.equal(rows.length, 6);
    const r = await send(`${A}/rentals/${rentalId}/release`, { method: "POST", headers: { "X-Renter-Key": renterKey } });
    assert.equal(r.status, 200);
    await until("release cascade", async () => allReleased(await levelStates(cf, TENANT_A, rentalId)), 30_000);
    assert.equal((await releaseEvidence(rentalId)).length, 5);
    assert.deepEqual(cf.outbound, []);
  });
});
