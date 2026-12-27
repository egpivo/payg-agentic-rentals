// Task 015 CF-4 exit criterion "renter-identity tests (§5.1)" plus the drills CF-3 deferred to CF-4
// (design §3.1, §3.4, §5.1; CF-3 PR #50 open question 1). Local Miniflare only, MOCK only.
// - eviction of the RenterDO between reserve and activate: the persisted sealed key pays for the payer
//   the provider stored at reserve time; negative control: with the ephemeral key of the Node runtime
//   the same sequence cannot pay (the payer changed);
// - recovery with an unavailable provider answers RECOVERING (retryable) and never resets the DO;
// - drill B (Workers port of the MCP SIGKILL after signing): the RenterDO is reset while its customer
//   payment is signed but parked at the mock facilitator; the next call recovers the SAME payment
//   (same txId, same bytes, no new signature);
// - drill A through MCP directly (no relay): the activation response is lost with the RenterDO; the
//   next call recovers the token by rotation and the lost token is dead.
// (Two sessions on one renter and a reset mid-sign: cf4-d2-conditions.test.ts, condition 3.)
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import topo from "../../../config/demo/d2-topology.json" with { type: "json" };
import { until } from "./fixtures/cf3-harness.ts";
import { compositeView } from "./fixtures/cf3-tree.ts";
import { type Cf4, connect, type McpSession, startCf4, tenantFor } from "./fixtures/cf4-harness.ts";

const cust = topo.customer;
const A_ID = cust.composite;
const renterOf = (user: string) => `${tenantFor(user)}/demo`;
const journalOf = (dump: any) => {
  const row = (dump.payg_protected_files ?? []).find((r: any) => r.name === "payments");
  return row ? (JSON.parse(row.json).payments as any[]) : [];
};
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

async function reserve(s: McpSession, requestId: string) {
  const r = await s.call("reserve_resource", { requestId, resourceId: cust.resourceId, durationSec: cust.durationSec });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.data.rentalId as string;
}

describe("Task 015 CF-4: eviction -> payment for the stored payer (design §3.4)", () => {
  test("persisted sealed key: reserve -> activate -> evict -> operate; reserve -> evict -> activate pays as the same payer", async () => {
    const cf = await startCf4();
    try {
      const s = await connect(cf, "alice", "demo");
      const renter = renterOf("alice");
      const first = await reserve(s, "cf4-evict-0001");
      const a = await s.call("activate_rental", { rentalId: first });
      assert.equal(a.ok, true, JSON.stringify(a));
      const st0 = await cf.renter(renter, "stats");
      await cf.renter(renter, "evict").catch(() => null);
      const op = await s.call("operate_device", { rentalId: first, operation: cust.operations[3] });
      assert.equal(op.ok, true, `the rental is usable after the eviction: ${JSON.stringify(op)}`);
      const st1 = await cf.renter(renter, "stats");
      assert.notEqual(st1.instanceId, st0.instanceId, "evicted");
      assert.equal(st1.payer, st0.payer, "same payer after the eviction (key loaded, not generated)");
      assert.equal((await s.call("release_rental", { rentalId: first })).ok, true);
      // The PAYER_MISMATCH case of design §3.4: the provider fixed the payer at reserve time.
      const second = await reserve(s, "cf4-evict-0002");
      const held = (await cf.op("composite", tenantFor("alice"), A_ID, "dumpTables")).rentals.find((r: any) => r.rental_id === second);
      assert.equal(held.payer, st0.payer, "the provider stored the renter's payer");
      await cf.renter(renter, "evict").catch(() => null);
      const b = await s.call("activate_rental", { rentalId: second });
      assert.equal(b.ok, true, `pays for the stored payer after an eviction: ${JSON.stringify(b)}`);
      const st2 = await cf.renter(renter, "stats");
      assert.equal(st2.payer, st0.payer);
      assert.equal(st2.signatures, 1, "the new instance signed once, with the same key");
      const p = journalOf(await cf.renter(renter, "dumpTables")).find((x) => x.signature?.txId === b.data.txId);
      assert.equal(p.intent.payer, st0.payer);
      assert.equal((await s.call("release_rental", { rentalId: second })).ok, true);
      assert.deepEqual(cf.outbound, []);
    } finally {
      await cf.close();
    }
  });

  test("negative control (test build only): with the ephemeral key the same reserve -> evict -> activate cannot pay", async () => {
    const cf = await startCf4({ mcpEnv: { TEST_EPHEMERAL_MOCK_KEY: "1" } });
    try {
      const s = await connect(cf, "alice", "demo");
      const renter = renterOf("alice");
      const rentalId = await reserve(s, "cf4-eph-0001");
      const st0 = await cf.renter(renter, "stats");
      await cf.renter(renter, "evict").catch(() => null);
      const b = await s.call("activate_rental", { rentalId });
      const st1 = await cf.renter(renter, "stats");
      assert.notEqual(st1.payer, st0.payer, "the ephemeral key changed with the eviction");
      assert.equal(b.ok, false, `must not activate: ${JSON.stringify(b)}`);
      assert.match(JSON.stringify(b), /PAYER_MISMATCH|SIGNING_OUTCOME_UNKNOWN|PAYMENT_REFUSED|PAYMENT_REJECTED/);
      const held = (await cf.op("composite", tenantFor("alice"), A_ID, "dumpTables")).rentals.find((r: any) => r.rental_id === rentalId);
      assert.equal(held.state, "HELD", "the rental was not paid");
      const ev = await cf.evidence(tenantFor("alice"));
      assert.equal(ev.settlements.length, 0, "nothing settled");
    } finally {
      await cf.close();
    }
  });
});

describe("Task 015 CF-4: renter identity and drills on one sandbox", () => {
  let cf: Cf4;
  before(async () => {
    cf = await startCf4();
  });
  after(async () => {
    await cf?.close();
  });

  test("recovery with an unavailable provider answers RECOVERING (retryable) to every tool call and never resets the DO", async () => {
    const s = await connect(cf, "bob", "demo");
    const renter = renterOf("bob");
    await cf.renter(renter, "setProviderDown", true);
    const st0 = await cf.renter(renter, "stats");
    for (const [name, args] of [
      ["list_resources", {}],
      ["list_rentals", {}],
      ["reserve_resource", { requestId: "cf4-rec-0001", resourceId: cust.resourceId, durationSec: cust.durationSec }],
    ] as const) {
      const r = await s.call(name, args);
      assert.deepEqual([r.ok, r.code, r.retryable, r.mode], [false, "RECOVERING", true, "MOCK"], `${name}: ${JSON.stringify(r)}`);
    }
    const st1 = await cf.renter(renter, "stats");
    assert.equal(st1.instanceId, st0.instanceId, "the DO was not reset");
    assert.equal(st1.recovered, false);
    assert.ok((await cf.renter(renter, "alarmState")).alarmAt !== null, "a retry is scheduled through the alarm");
    assert.ok((await s.tools()).includes("activate_rental"), "tools/list itself is local and still served");
    await cf.renter(renter, "setProviderDown", false);
    const ok = await s.call("list_resources");
    assert.equal(ok.ok, true, JSON.stringify(ok));
    const st2 = await cf.renter(renter, "stats");
    assert.equal(st2.instanceId, st0.instanceId, "same instance throughout");
    assert.equal(st2.recovered, true);
    await s.close();
  });

  async function parkedActivation(s: McpSession, user: string, requestId: string) {
    const renter = renterOf(user);
    const T = tenantFor(user);
    const rentalId = await reserve(s, requestId);
    await cf.hold(T, 1);
    const before = ((await cf.evidence(T)).held as string[]).length;
    const pending = s.call("activate_rental", { rentalId }).catch((e) => ({ thrown: String(e) }));
    const txId = await until("customer settle held", async () => {
      const h = (await cf.evidence(T)).held as string[];
      return h.length > before ? h.at(-1)! : null;
    });
    const j1 = journalOf(await cf.renter(renter, "dumpTables"));
    assert.equal(j1.length, 1);
    assert.ok(["signed", "submitted"].includes(j1[0].state), j1[0].state);
    assert.equal(j1[0].signature.txId, txId);
    assert.equal((await cf.evidence(T)).settlements.filter((x: any) => x.txId === txId).length, 0, "not settled at the kill point");
    const st = await cf.renter(renter, "stats");
    assert.equal(st.signatures, 1);
    return { renter, T, rentalId, txId, journal: j1[0], bytesSha: sha(j1[0].signature.signedTxnB64), stats: st, pending };
  }

  test("drill B (Workers): RenterDO reset after signing, before settlement -> the same payment is recovered, never re-signed", async () => {
    const s = await connect(cf, "carol", "demo");
    const k = await parkedActivation(s, "carol", "cf4-drill-b-0001");
    await cf.renter(k.renter, "evict").catch(() => null); // the Workers equivalent of SIGKILL
    await k.pending;
    assert.equal((await cf.release(k.T)).released, 1);
    await until("A ACTIVE", async () => compositeView(await cf.op("composite", k.T, A_ID, "dumpTables"), k.rentalId)?.state === "ACTIVE");
    const a = await until("activation after the reset", async () => {
      const x = await s.call("activate_rental", { rentalId: k.rentalId });
      return x.ok ? x : null;
    });
    assert.deepEqual([a.data.txId, a.data.paymentId], [k.txId, k.journal.paymentId], "the same payment");
    const st = await cf.renter(k.renter, "stats");
    assert.notEqual(st.instanceId, k.stats.instanceId);
    assert.equal(st.signatures, 0, "the restarted RenterDO never signs");
    const j2 = journalOf(await cf.renter(k.renter, "dumpTables"));
    assert.equal(j2.length, 1, "no new payment id");
    assert.equal(sha(j2[0].signature.signedTxnB64), k.bytesSha, "byte-identical signed transaction");
    const logs: string[] = await cf.renter(k.renter, "logs");
    assert.ok(
      logs.some((l) => l.includes('"event":"renter.recovered"')),
      "gated recovery ran before the call was served",
    );
    const op = await s.call("operate_device", { rentalId: k.rentalId, operation: cust.operations[0] });
    assert.equal(op.ok, true, JSON.stringify(op));
    const ev = await cf.evidence(k.T);
    assert.equal(ev.settlements.filter((x: any) => x.txId === k.txId).length, 1, "exactly one settlement");
    assert.equal(ev.settlements.length, 6, "customer->A plus five component payments");
    assert.equal((await s.call("release_rental", { rentalId: k.rentalId })).ok, true);
    await s.close();
  });

  test("drill A through MCP directly: the activation response is lost with the RenterDO; the token is recovered by rotation, the lost token is dead", async () => {
    const s = await connect(cf, "alice", "demo");
    const k = await parkedActivation(s, "alice", "cf4-drill-ad-0001");
    await cf.renter(k.renter, "evict").catch(() => null);
    await k.pending;
    await cf.release(k.T);
    const tokens = async () =>
      ((await cf.op("composite", k.T, A_ID, "dumpTables")).access_tokens ?? [])
        .filter((r: any) => r.rental_id === k.rentalId)
        .map((r: any) => sha(String(r.token_hash)));
    const oldToken = await until("A issued the customer token into the lost response", async () => {
      const f = await tokens();
      return f.length === 1 ? f[0] : null;
    });
    const a = await until("token recovery", async () => {
      const x = await s.call("activate_rental", { rentalId: k.rentalId });
      return x.ok ? x : null;
    });
    assert.equal(a.data.state, "ACTIVE");
    assert.equal(a.data.tokenRecovered, true, "token recovered by rotation");
    assert.equal(a.data.txId, k.txId);
    const now = await tokens();
    assert.equal(now.length, 1);
    assert.notEqual(now[0], oldToken, "rotation replaced the token; the lost one is invalid");
    const op = await s.call("operate_device", { rentalId: k.rentalId, operation: cust.operations[0] });
    assert.equal(op.ok, true, "usable after recovery");
    assert.equal((await cf.renter(k.renter, "stats")).signatures, 0, "no new signature");
    assert.equal(journalOf(await cf.renter(k.renter, "dumpTables")).length, 1, "one payment id");
    assert.equal((await cf.evidence(k.T)).settlements.filter((x: any) => x.txId === k.txId).length, 1);
    assert.equal((await s.call("release_rental", { rentalId: k.rentalId })).ok, true);
    assert.deepEqual(cf.outbound, []);
    await s.close();
  });
});
