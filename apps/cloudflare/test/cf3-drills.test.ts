// Task 015 CF-3 exit criteria "drills + cross-tenant test in Miniflare" (design §5.1, §5.2, §2.4):
// - drill C, component unavailable (Workers port of storyline.ts `drillComponentUnavailable`): the
//   customer's settle is parked, a leaf provider goes down (test-build "down" switch = a killed
//   process), the settle is released; the customer is never told ACTIVE, A records the refund it
//   owes without claiming it was paid, the dead leaf's release stays a durable obligation, and it
//   completes with evidence once the provider is back (reconciled from the DO alarm);
// - crash/restart drill: every DO of the tree is reset (`ctx.abort()`) while HELD and again while
//   ACTIVE; state replays from DO storage and the rental completes;
// - bounded catalogue discovery: a composite whose component is down at first use answers a
//   retryable 503 CATALOG_UNAVAILABLE (one attempt, no sleep loop), serves from its catalogue
//   snapshot after a restart, and recovers on its own (alarm) once the component is back;
// - cross-tenant isolation with composites: two tenants hold the same exclusive resources at once
//   (separate sandboxes, D-11(a)); a composite's own fetch refuses another tenant's URL before the
//   router; tenant B's state is unchanged by tenant A.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import topo from "../../../config/demo/d2-topology.json" with { type: "json" };
import { newKey, newRenterKey, signFor, startMockAlgod } from "../../rental-server/test/helpers.ts";
import { tenantOf } from "../src/identity.ts";
import { type Cf3, P, startCf3, TENANT_A, TENANT_B, until } from "./fixtures/cf3-harness.ts";
import { A_ID, compositeView, levelStates, providerRental } from "./fixtures/cf3-tree.ts";

const cust = topo.customer;
const VICTIM = topo.drills.componentUnavailable.providerId;
const TENANT_C = tenantOf("https://stub-idp.payg.test/", "carol");
const TENANT_D = tenantOf("https://stub-idp.payg.test/", "dave");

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

const post = (tenant: string, url: string, body: unknown, headers: Record<string, string> = {}) =>
  cf.asTenant(tenant, url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

async function reserve(tenant: string, renterKey: string, payer: string, requestId: string) {
  const r = await post(
    tenant,
    `${P(tenant, A_ID)}/rentals`,
    { resourceId: cust.resourceId, durationSec: cust.durationSec, payer, idempotencyKey: requestId },
    { "X-Renter-Key": renterKey, "X-Agent-Ref": "cf3-customer" },
  );
  assert.equal(r.status, 201, await r.clone().text());
  return ((await r.json()) as any).rentalId as string;
}

async function sign(tenant: string, rentalId: string, renterKey: string, keyB64: string) {
  const r402 = await cf.asTenant(tenant, `${P(tenant, A_ID)}/rentals/${rentalId}/activate`, {
    method: "POST",
    headers: { "X-Renter-Key": renterKey },
  });
  assert.equal(r402.status, 402);
  return signFor(r402, keyB64, algod.url);
}

const activate = (tenant: string, rentalId: string, renterKey: string, header: string) =>
  cf.asTenant(tenant, `${P(tenant, A_ID)}/rentals/${rentalId}/activate`, {
    method: "POST",
    headers: { "X-Renter-Key": renterKey, "PAYMENT-SIGNATURE": header },
  });

async function activateUntilActive(tenant: string, rentalId: string, renterKey: string, header: string) {
  return until("A ACTIVE", async () => {
    const res = await activate(tenant, rentalId, renterKey, header);
    const b = (await res.json()) as any;
    if (res.status === 200) return b;
    assert.equal(res.status, 202, JSON.stringify(b));
    return null;
  });
}

const release = (tenant: string, rentalId: string, renterKey: string) =>
  cf.asTenant(tenant, `${P(tenant, A_ID)}/rentals/${rentalId}/release`, { method: "POST", headers: { "X-Renter-Key": renterKey } });

const TREE = ["media-campaign", "event-production", "venue-provider", "av-provider", "livestream-provider", "ads-provider"];
async function resetTree(tenant: string) {
  for (const id of TREE) {
    const r = await cf.op(id.endsWith("-provider") ? "provider" : "composite", tenant, id, "reset");
    // ctx.abort() ends the call that triggered it: the caller sees an error, never a result.
    assert.ok(r === null || r.thrown !== undefined, `reset ${id}: ${JSON.stringify(r)}`);
  }
}

describe("Task 015 CF-3: drill C, component unavailable (Workers)", () => {
  test("never ACTIVE, refund owed (not claimed), the dead leaf's release is durable and completes after restore", async () => {
    const T = TENANT_A;
    const who = newKey();
    const renterKey = newRenterKey();
    const rentalId = await reserve(T, renterKey, who.address, "cf3-drill-c-0001");
    const held = await levelStates(cf, T, rentalId);
    assert.equal(held.length, 6);
    assert.ok(held.filter((l) => l.level === "primitive").every((l) => l.providerState === "HELD"));
    const s = await sign(T, rentalId, renterKey, who.keyB64);
    // The customer pays; while its settle is parked, the leaf provider goes down (before acquisition).
    await cf.hold(T, 1);
    const act = activate(T, rentalId, renterKey, s.header);
    await until("customer settle held", async () => ((await cf.evidence(T)).held as string[]).includes(s.txId));
    assert.deepEqual(await cf.op("provider", T, VICTIM, "setDown", true), { down: true });
    assert.equal((await cf.release(T)).released, 1);
    const res = await act;
    const body = (await res.json()) as any;
    assert.notEqual(res.status === 200 && body?.rental?.state, "ACTIVE", "the customer is never told ACTIVE");
    const vA = await until(
      "A on the refund path with the refund obligation recorded",
      async () => {
        const v = compositeView(await cf.dump("composite", T, A_ID), rentalId);
        return v && ["REFUND_DUE", "REFUND_PENDING"].includes(v.state) && v.accounting.some((x) => x.kind === "customer_refund_owed")
          ? v
          : null;
      },
      30_000,
    );
    assert.equal(vA.customerPaymentTxId, s.txId);
    assert.ok(!vA.accounting.some((x) => x.kind === "customer_refund_settled"), "no refund reported without tx evidence");
    const again = await activate(T, rentalId, renterKey, s.header);
    const ab = (await again.json()) as any;
    assert.notEqual(again.status === 200 && ab?.rental?.state, "ACTIVE", "still never ACTIVE");
    const outstanding = await until("victim release outstanding", async () => {
      const obls = (await levelStates(cf, T, rentalId)).flatMap((l) => l.obligations);
      return obls.some((o: any) => o.state !== "done" && o.kind === "release_component") ? obls : null;
    });
    assert.ok(outstanding.length > 0);
    // Restore: the pending release completes with evidence, driven by the composites' alarms.
    assert.deepEqual(await cf.op("provider", T, VICTIM, "setDown", false), { down: false });
    await until(
      "obligations closed after restore",
      async () =>
        (await levelStates(cf, T, rentalId)).every((l) =>
          l.obligations.every((o: any) => o.kind !== "release_component" || o.state === "done"),
        ),
      60_000,
    );
    const vA2 = compositeView(await cf.dump("composite", T, A_ID), rentalId)!;
    assert.notEqual(vA2.state, "REFUNDED", "REFUNDED never without matching refund tx evidence");
    const ev = await cf.evidence(T);
    assert.equal(ev.settlements.filter((x: any) => x.txId === s.txId).length, 1, "one customer settlement");
    assert.deepEqual(cf.outbound, []);
  });
});

describe("Task 015 CF-3: crash/restart drill (DO reset)", () => {
  test("every DO of the tree reset while HELD and again while ACTIVE: state replays from storage, the rental completes", async () => {
    const T = TENANT_C;
    const who = newKey();
    const renterKey = newRenterKey();
    const rentalId = await reserve(T, renterKey, who.address, "cf3-restart-0001");
    await resetTree(T);
    const s = await sign(T, rentalId, renterKey, who.keyB64);
    const a = await activateUntilActive(T, rentalId, renterKey, s.header);
    assert.equal(a.payment.txId, s.txId);
    const token = a.accessToken as string;
    await until("tree ACTIVE", async () => {
      const ls = await levelStates(cf, T, rentalId);
      return ls.length === 6 && ls.every((l) => l.providerState === "ACTIVE");
    });
    await resetTree(T);
    const op = await post(
      T,
      `${P(T, A_ID)}/device/${cust.resourceId}/operations`,
      { operation: cust.operations[0] },
      { Authorization: `Bearer ${token}` },
    );
    assert.equal(op.status, 200, `operation after reset: ${await op.clone().text()}`);
    const v = (await (await cf.asTenant(T, `${P(T, A_ID)}/rentals/${rentalId}`, { headers: { "X-Renter-Key": renterKey } })).json()) as any;
    assert.equal(v.state, "ACTIVE");
    assert.equal((await release(T, rentalId, renterKey)).status, 200);
    await until(
      "release cascade after resets",
      async () => {
        const ls = await levelStates(cf, T, rentalId);
        return ls.length === 6 && ls.every((l) => l.providerState === "ENDED" && l.obligations.every((o: any) => o.state === "done"));
      },
      30_000,
    );
    const ev = await cf.evidence(T);
    assert.equal(ev.settlements.length, 6, "six payments, none repeated across the resets");
    assert.equal(new Set(ev.settlements.map((x: any) => x.txId)).size, 6);
  });
});

describe("Task 015 CF-3: bounded catalogue discovery", () => {
  test("component down at first use: retryable 503 (one attempt), snapshot after a restart, recovery from the alarm", async () => {
    const T = TENANT_D;
    const B = P(T, "event-production");
    await cf.op("provider", T, VICTIM, "setDown", true);
    const t0 = Date.now();
    const first = await cf.asTenant(T, `${B}/resources`);
    assert.equal(first.status, 503);
    assert.equal(first.headers.get("Retry-After"), "1");
    const fb = (await first.json()) as any;
    assert.equal(fb.error, "CATALOG_UNAVAILABLE");
    assert.equal(fb.retryable, true);
    assert.ok(Date.now() - t0 < 10_000, "one bounded attempt, no retry loop inside the request");
    const st = await cf.op("composite", T, "event-production", "alarmState");
    assert.ok(
      st.alarmAt !== null && st.alarmAt - Date.now() <= topo.reconcileIntervalMs + 1_000,
      "next attempt scheduled through the alarm",
    );
    // Back up: the alarm's attempt discovers the catalogue without any customer request.
    await cf.op("provider", T, VICTIM, "setDown", false);
    await until(
      "catalogue snapshot written by the alarm",
      async () => ((await cf.dump("composite", T, "event-production")).catalog_snapshot ?? []).length === 1,
    );
    assert.equal((await cf.asTenant(T, `${B}/resources`)).status, 200);
    // Down again, then a restart: the composite serves its last verified catalogue (as on Node).
    await cf.op("provider", T, VICTIM, "setDown", true);
    await cf.op("composite", T, "event-production", "reset");
    const fromSnapshot = await cf.asTenant(T, `${B}/resources`);
    assert.equal(fromSnapshot.status, 200, await fromSnapshot.clone().text());
    await cf.op("provider", T, VICTIM, "setDown", false);
  });
});

describe("Task 015 CF-3: cross-tenant isolation with composites (design §2.4 item 5, D-11(a))", () => {
  test("two tenants hold the same exclusive tree at once; a composite cannot reach another tenant; B's state is untouched by A", async () => {
    const ka = newRenterKey();
    const kb = newRenterKey();
    const ra = await reserve(TENANT_A, ka, newKey().address, "cf3-xt-a");
    const beforeB = await cf.dump("composite", TENANT_B, A_ID);
    const rb = await reserve(TENANT_B, kb, newKey().address, "cf3-xt-b");
    const la = await levelStates(cf, TENANT_A, ra);
    const lb = await levelStates(cf, TENANT_B, rb);
    assert.equal(la.length, 6);
    assert.equal(lb.length, 6);
    // Every link of each tenant's tree names only its own tenant.
    for (const [T, r] of [
      [TENANT_A, ra],
      [TENANT_B, rb],
    ] as const) {
      const dA = await cf.dump("composite", T, A_ID);
      const v = compositeView(dA, r)!;
      for (const l of v.links) assert.ok(l.providerUrl.startsWith(`https://payg.internal/t/${T}/`), l.providerUrl);
    }
    // A tenant-A composite's own fetch refuses tenant-B URLs before anything is forwarded.
    for (const url of [`${P(TENANT_B, "venue-provider")}/resources`, `${P(TENANT_B, A_ID)}/resources`, "https://example.com/"]) {
      const probe = await cf.op("composite", TENANT_A, A_ID, "probeFetch", url);
      assert.equal(probe.refused, true, `${url}: ${JSON.stringify(probe)}`);
      assert.equal(probe.code, "TENANT_CONFINEMENT");
    }
    // The customer side is confined the same way (harness = the CF-4 RenterDO stand-in).
    const cross = await cf.asTenant(TENANT_A, `${P(TENANT_B, A_ID)}/rentals/${rb}`, { headers: { "X-Renter-Key": kb } });
    assert.equal(cross.status, 421);
    assert.equal(cross.headers.get("x-harness-refused"), "1");
    // Tenant A's activity changes nothing in tenant B: B's rental and primitives are as reserved.
    const vb = compositeView(await cf.dump("composite", TENANT_B, A_ID), rb)!;
    assert.equal(vb.state, "HELD");
    assert.equal((beforeB.composite_rentals ?? []).length + 1, (await cf.dump("composite", TENANT_B, A_ID)).composite_rentals.length);
    for (const l of lb.filter((x) => x.level === "primitive")) {
      const d = await cf.dump("provider", TENANT_B, l.id);
      assert.equal(providerRental(d, l.rentalId)?.state, "HELD", `${l.id} in tenant B`);
      assert.equal(d.rentals.length, 1, `${l.id} in tenant B holds only tenant B's rental`);
    }
    // Per-tenant facilitator ledgers.
    const evB = await cf.evidence(TENANT_B);
    assert.equal(evB.settlements.length, 0, "tenant B paid nothing");
    assert.deepEqual(cf.outbound, []);
  });
});
