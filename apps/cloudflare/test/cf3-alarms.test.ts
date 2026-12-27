// Task 015 CF-3 "multiplexed alarms" (design §1.6, §5.1 "Tenant and alarm tests", D-11(a), D-13(a)):
// one alarm slot per DO = min(reconcile deadline while pending work exists, last_activity_at +
// IDLE_TTL_MS). Short timings for the test (RECONCILE_INTERVAL_MS=200, IDLE_TTL_MS=1500; the
// defaults are 5 s and 7 days):
// - a DO with no pending work does not re-arm the reconciler: its alarm is the idle deadline;
// - a DO with pending work (an unexpired hold) re-arms at the reconcile interval and is never
//   deleted, even long after its idle deadline;
// - once the work is gone, the idle deadline deletes the DO's own storage (`deleteAll()`), for a
//   provider, a composite and the per-tenant mock facilitator ledger; a later request starts a
//   fresh, empty instance;
// - every request records last_activity_at.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { newKey, newRenterKey } from "../../rental-server/test/helpers.ts";
import { alarmConfig, DEFAULT_IDLE_TTL_MS, DEFAULT_RECONCILE_INTERVAL_MS } from "../src/alarms.ts";
import { tenantOf } from "../src/identity.ts";
import { type Cf3, P, startCf3, until, untilWallClock } from "./fixtures/cf3-harness.ts";

const RECONCILE = 200;
const IDLE = 1500;
const T1 = tenantOf("https://stub-idp.payg.test/", "alarm-1");
const T2 = tenantOf("https://stub-idp.payg.test/", "alarm-2");
const T3 = tenantOf("https://stub-idp.payg.test/", "alarm-3");

let cf: Cf3;
before(async () => {
  cf = await startCf3({ alarmVars: { RECONCILE_INTERVAL_MS: String(RECONCILE), IDLE_TTL_MS: String(IDLE) } });
});
after(async () => {
  await cf?.close();
});

// "IDLE + 1000 ms later" means 1 s past a DO-reported idle deadline. Those deadlines are wall-clock
// instants and workerd fires alarms on the wall clock, so the wait is measured on that clock too
// (untilWallClock), not with a monotonic sleep that a host wall-clock step can outrun.
const pastIdle = (...idleDeadlines: number[]) => untilWallClock(Math.max(...idleDeadlines) + 1000);

describe("Task 015 CF-3: alarm configuration", () => {
  test("defaults (5 s reconcile, 7-day idle TTL) and fail-closed parsing", () => {
    assert.deepEqual(alarmConfig({}), { reconcileMs: DEFAULT_RECONCILE_INTERVAL_MS, idleTtlMs: DEFAULT_IDLE_TTL_MS });
    assert.equal(DEFAULT_IDLE_TTL_MS, 7 * 24 * 3600 * 1000, "D-13(a): idle tenants deleted after 7 days");
    assert.deepEqual(alarmConfig({ RECONCILE_INTERVAL_MS: "500", IDLE_TTL_MS: "2000" }), { reconcileMs: 500, idleTtlMs: 2000 });
    for (const bad of [{ RECONCILE_INTERVAL_MS: "5s" }, { RECONCILE_INTERVAL_MS: "10" }, { IDLE_TTL_MS: "-1" }, { IDLE_TTL_MS: "1e9" }])
      assert.throws(() => alarmConfig(bad), /milliseconds/);
  });
});

describe("Task 015 CF-3: multiplexed alarm on ProviderDO", () => {
  test("no pending work: the alarm is the idle deadline (no reconciler re-arm); idle deletion empties the DO", async () => {
    const r = await cf.asTenant(T1, `${P(T1, "ads-provider")}/resources`);
    assert.equal(r.status, 200);
    const st = await cf.op("provider", T1, "ads-provider", "alarmState");
    assert.ok(st.lastActivityAt, "the request recorded last_activity_at");
    assert.equal(st.alarmAt, st.idleDeadline, "only the idle deadline is armed");
    await until("idle deletion", async () => Object.keys(await cf.dump("provider", T1, "ads-provider")).length === 0, 10_000);
    // A later request starts a fresh instance (schema re-created, nothing carried over).
    const again = await cf.asTenant(T1, `${P(T1, "ads-provider")}/resources`);
    assert.equal(again.status, 200);
    assert.equal((await cf.dump("provider", T1, "ads-provider")).rentals.length, 0);
  });

  test("pending work (an unexpired hold): reconciler re-armed at its interval, never deleted; deleted once the hold is gone", async () => {
    const renterKey = newRenterKey();
    const res = await cf.asTenant(T2, `${P(T2, "venue-provider")}/rentals`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Renter-Key": renterKey, "X-Agent-Ref": "alarm-test" },
      body: JSON.stringify({ resourceId: "room-01", durationSec: 300, payer: newKey().address, idempotencyKey: "alarm-hold-1" }),
    });
    assert.equal(res.status, 201);
    const rentalId = ((await res.json()) as any).rentalId as string;
    const st = await cf.op("provider", T2, "venue-provider", "alarmState");
    assert.ok(st.alarmAt - Date.now() <= RECONCILE + 50, `reconcile deadline armed (${st.alarmAt - Date.now()} ms)`);
    assert.ok(st.alarmAt < st.idleDeadline);
    await pastIdle(st.idleDeadline);
    const d = await cf.dump("provider", T2, "venue-provider");
    assert.equal(d.rentals?.length, 1, "a DO with pending work is not deleted after its idle deadline");
    const st2 = await cf.op("provider", T2, "venue-provider", "alarmState");
    assert.ok(st2.alarmAt - Date.now() <= RECONCILE + 50, "still reconciling");
    // Work gone: cancel the hold -> no pending work -> the idle deadline deletes the DO.
    const c = await cf.asTenant(T2, `${P(T2, "venue-provider")}/rentals/${rentalId}/cancel`, {
      method: "POST",
      headers: { "X-Renter-Key": renterKey },
    });
    assert.equal(c.status, 200, await c.clone().text());
    const st3 = await cf.op("provider", T2, "venue-provider", "alarmState");
    await until(
      "reconciler stops re-arming",
      async () => {
        const s = await cf.op("provider", T2, "venue-provider", "alarmState");
        return s.alarmAt === null || s.alarmAt === s.idleDeadline;
      },
      5_000,
    );
    assert.ok(st3.lastActivityAt >= st2.lastActivityAt);
    await until(
      "idle deletion after the work is gone",
      async () => Object.keys(await cf.dump("provider", T2, "venue-provider")).length === 0,
      10_000,
    );
  });
});

describe("Task 015 CF-3: multiplexed alarm on CompositeDO and the facilitator ledger", () => {
  test("a composite with a held rental keeps reconciling; after cancel, it and the tenant ledger delete themselves when idle", async () => {
    const renterKey = newRenterKey();
    const B = P(T3, "event-production");
    const r = await cf.asTenant(T3, `${B}/rentals`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Renter-Key": renterKey, "X-Agent-Ref": "alarm-test" },
      body: JSON.stringify({ resourceId: "event-package-01", durationSec: 240, payer: newKey().address, idempotencyKey: "alarm-comp-1" }),
    });
    assert.equal(r.status, 201, await r.clone().text());
    const rentalId = ((await r.json()) as any).rentalId as string;
    await cf.evidence(T3); // touch the tenant's ledger DO
    const ledger = await cf.op("facilitator", T3, "", "alarmState");
    const st = await cf.op("composite", T3, "event-production", "alarmState");
    assert.ok(st.alarmAt - Date.now() <= RECONCILE + 50, "pending work: reconcile deadline armed");
    await pastIdle(st.idleDeadline, ledger.idleDeadline);
    assert.equal((await cf.dump("composite", T3, "event-production")).composite_rentals?.length, 1, "not deleted while pending");
    // The ledger has no pending work: it is gone after its idle deadline.
    assert.equal(Object.keys(await cf.op("facilitator", T3, "", "dumpTables")).length, 0, "idle tenant ledger deleted");
    const c = await cf.asTenant(T3, `${B}/rentals/${rentalId}/cancel`, { method: "POST", headers: { "X-Renter-Key": renterKey } });
    assert.equal(c.status, 200, await c.clone().text());
    // The cancel creates release obligations; the alarm runs them, then the DO goes idle and deletes itself.
    await until(
      "composite idle deletion",
      async () => Object.keys(await cf.dump("composite", T3, "event-production")).length === 0,
      20_000,
    );
    for (const id of ["venue-provider", "av-provider", "livestream-provider"])
      await until(`${id} idle deletion`, async () => Object.keys(await cf.dump("provider", T3, id)).length === 0, 20_000);
    assert.deepEqual(cf.outbound, []);
  });
});
