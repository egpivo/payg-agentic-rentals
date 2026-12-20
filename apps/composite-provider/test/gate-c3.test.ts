// Gate C3 acceptance (Task 007.3): a generic Composite Provider over three primitive providers,
// end to end through the ORDINARY rental protocol over real loopback HTTP, mock payments only.
// Deterministic: one FakeClock, no sleeps; "provider down" cuts every connection.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { newKey, newRenterKey } from "../../rental-server/test/helpers.ts";
import { MockRefunds, type Primitive, World } from "./world.ts";

const ROLES = ["venue", "av", "livestream"] as const;

let w: World;
let prims: Record<(typeof ROLES)[number], Primitive>;

beforeEach(async () => {
  w = await new World().init();
  prims = { venue: await w.primitive("venue"), av: await w.primitive("av"), livestream: await w.primitive("livestream") };
});
afterEach(() => w.close());

const comps = () => Object.fromEntries(ROLES.map((r) => [r, { url: prims[r].url, deviceUrl: prims[r].deviceUrl }]));
const links = (c: Awaited<ReturnType<World["composite"]>>, rentalId: string) => {
  const l = c.p.store.get(rentalId)!;
  return Object.fromEntries(l.links.map((x) => [x.role, x])) as Record<string, (typeof l.links)[number]>;
};
const settles = () => ROLES.map((r) => prims[r].facilitator.settleCalls.length);

describe("Gate C3 — generic Composite Provider (mock settlement)", () => {
  test("happy path: ordinary protocol → 3 holds → customer pays → composite pays components → backing ACTIVE → forwarded ops → release", async () => {
    const c = await w.composite("event-production", comps());

    // Discovery: the composite is an ordinary Resource with composite metadata.
    const res = (await (await fetch(`${c.url}/resources/${c.resourceId}`)).json()) as any;
    assert.equal(res.kind, "composite");
    assert.equal(res.depth, 1);
    assert.equal(res.leaves, 3);
    assert.equal(res.payTo, c.cfg.payTo);
    assert.deepEqual(res.operations.sort(), [
      "av/power_on",
      "av/self_test",
      "livestream/self_test",
      "livestream/start_stream",
      "venue/status_check",
      "venue/unlock",
    ]);
    const man = (await (await fetch(`${c.url}/resources/${c.resourceId}/manifest`)).json()) as any;
    assert.equal(man.manifestId, res.manifestId);

    const r = await c.reserve();
    assert.equal(r.res.status, 201, JSON.stringify(r.body));
    const L = links(c, r.body.rentalId);
    // Every component is held BEFORE any customer payment is possible, and the customer hold nests inside.
    for (const role of ROLES) {
      const v = await prims[role].view(L[role].componentRentalId!, L[role].renterKey);
      assert.equal(v.state, "HELD", role);
      assert.ok(r.body.holdUntil < v.holdUntil, `${role}: customer hold nested inside the component hold`);
      assert.equal(v.payer, c.p.payer.payer, "composite reserves as itself");
    }
    // Standard 402 challenge to the COMPOSITE's payTo for the composite price.
    const r402 = await fetch(`${c.url}/rentals/${r.body.rentalId}/activate`, { method: "POST", headers: r.key });
    assert.equal(r402.status, 402);
    const req = decodePaymentRequiredHeader(r402.headers.get("PAYMENT-REQUIRED")!).accepts[0];
    assert.equal(req.payTo, c.cfg.payTo);
    assert.equal(req.amount, "150000");
    assert.deepEqual(settles(), [0, 0, 0], "no component paid before the customer");

    const { signFor } = await import("../../rental-server/test/helpers.ts");
    const s = await signFor(r402, r.who.keyB64, w.algod.url);
    const act = await c.activate(r.body.rentalId, r.renterKey, s.header);
    assert.equal(act.res.status, 200, JSON.stringify(act.body));
    assert.equal(typeof act.body.accessToken, "string");
    assert.equal(act.body.rental.state, "ACTIVE");
    assert.equal(c.facilitator.settleCalls.length, 1, "customer paid once");
    assert.deepEqual(settles(), [1, 1, 1], "each component paid exactly once");
    for (const role of ROLES) {
      const v = await prims[role].view(L[role].componentRentalId!, L[role].renterKey);
      assert.equal(v.state, "ACTIVE", role);
      assert.equal(v.payments[0].payTo, prims[role].cfg.payTo, `${role} paid at its own payTo`);
      assert.ok(act.body.rental.exclusiveUntil <= v.exclusiveUntil - c.cfg.composition.skewSec, `${role}: access window nested`);
    }
    const ev = c.p.store.events(r.body.rentalId).map((e) => e.event);
    const idx = (e: string) => ev.indexOf(e);
    assert.ok(ev.filter((e) => e === "component.held").length === 3);
    assert.ok(ev.lastIndexOf("component.held") < idx("customer.payment_claimed"), "holds before customer payment");
    assert.ok(idx("customer.payment_claimed") < idx("component.payment_intent"), "customer payment before component payments");
    assert.ok(ev.lastIndexOf("component.paid") < idx("composite.active"), "ACTIVE only after every component paid");

    // Access gateway: each operation is forwarded to its own primitive device.
    const token = act.body.accessToken as string;
    for (const [role, op] of [
      ["venue", "unlock"],
      ["av", "power_on"],
      ["livestream", "start_stream"],
    ] as const) {
      const o = await c.operate(token, `${role}/${op}`);
      assert.equal(o.status, 200, JSON.stringify(o.body));
      assert.equal(o.body.component, role);
      assert.equal(o.body.result.operation, op);
      assert.deepEqual(prims[role].ops.at(-1), { resourceId: prims[role].resourceId, rentalId: L[role].componentRentalId, op });
    }
    assert.equal((await c.operate(token, "venue/power_on")).status, 422, "operation not offered by that component");
    const view = await c.view(r.body.rentalId, r.renterKey);
    assert.equal(view.state, "ACTIVE");
    assert.equal(view.composite.state, "ACTIVE");
    assert.ok(view.composite.components.every((x: any) => x.paymentStatus === "confirmed" && x.observed === "ACTIVE"));

    // Release propagates to every primitive provider.
    const rel = await c.release(r.body.rentalId, r.renterKey);
    assert.equal(rel.status, 200);
    assert.deepEqual(
      rel.body.backing.map((b: any) => b.state),
      ["done", "done", "done"],
    );
    for (const role of ROLES) assert.equal((await prims[role].view(L[role].componentRentalId!, L[role].renterKey)).state, "ENDED", role);
    assert.equal((await c.operate(token, "venue/unlock")).status, 403, "customer token revoked");
    assert.deepEqual(c.p.store.unfinished(), [], "nothing left to do");
  });

  test("component unavailable at reservation → refused, no customer payment possible, acquired holds released", async () => {
    // Someone else rents av/room-01 directly.
    const other = newKey();
    const occ = await fetch(`${prims.av.url}/rentals`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Renter-Key": newRenterKey() },
      body: JSON.stringify({ resourceId: "room-01", durationSec: 300, payer: other.address, idempotencyKey: "other" }),
    });
    assert.equal(occ.status, 201);
    const c = await w.composite("event-production", comps());
    const r = await c.reserve();
    assert.equal(r.res.status, 409);
    assert.equal(r.body.error, "COMPONENT_UNAVAILABLE");
    assert.deepEqual(r.body.unavailable, ["av"]);
    const L = links(c, r.body.rentalId);
    assert.equal(L.av.componentRentalId, null);
    for (const role of ["venue", "livestream"]) {
      const v = await prims[role as "venue"].view(L[role].componentRentalId!, L[role].renterKey);
      assert.equal(v.state, "EXPIRED");
      assert.equal(v.endReason, "cancelled", `${role} hold released`);
    }
    // The customer cannot pay: the customer rental itself is cancelled.
    const r402 = await c.activate(r.body.rentalId, r.renterKey);
    assert.notEqual(r402.res.status, 402);
    assert.equal(c.facilitator.verifyCalls.length + c.facilitator.settleCalls.length, 0);
    assert.deepEqual(settles(), [0, 0, 0]);
    assert.deepEqual(c.p.store.unfinished(), []);
  });

  test("component lost between hold and payment → payment refused before settlement; holds released (obligation survives an outage)", async () => {
    const c = await w.composite("event-production", comps());
    const r = await c.reserve();
    assert.equal(r.res.status, 201);
    const L = links(c, r.body.rentalId);
    await prims.livestream.down();
    const r402 = await fetch(`${c.url}/rentals/${r.body.rentalId}/activate`, { method: "POST", headers: r.key });
    const { signFor } = await import("../../rental-server/test/helpers.ts");
    const s = await signFor(r402, r.who.keyB64, w.algod.url);
    const act = await c.activate(r.body.rentalId, r.renterKey, s.header);
    assert.equal(act.res.status, 409);
    assert.equal(act.body.error, "COMPONENT_UNAVAILABLE");
    assert.equal(c.facilitator.settleCalls.length, 0, "customer payment never settled");
    assert.deepEqual(settles(), [0, 0, 0]);
    for (const role of ["venue", "av"] as const)
      assert.equal((await prims[role].view(L[role].componentRentalId!, L[role].renterKey)).endReason, "cancelled");
    // livestream is unreachable: its release obligation stays open and is completed once it is back.
    let rec = c.p.store.get(r.body.rentalId)!.rec;
    assert.equal(rec.state, "EXPIRED");
    assert.equal(rec.obligations.find((o) => o.target === L.livestream.key)!.state, "pending");
    await prims.livestream.up();
    await c.p.reconciler.runOnce();
    rec = c.p.store.get(r.body.rentalId)!.rec;
    assert.ok(rec.obligations.every((o) => o.state === "done" && o.evidence));
    assert.equal((await prims.livestream.view(L.livestream.componentRentalId!, L.livestream.renterKey)).endReason, "cancelled");
  });

  test("provider down during release → obligation persisted, completed after it comes back (and after a composite restart)", async () => {
    const c = await w.composite("event-production", comps());
    const r = await c.rent();
    assert.equal(r.act!.res.status, 200);
    const L = links(c, r.body.rentalId);
    await prims.av.down();
    const rel = await c.release(r.body.rentalId, r.renterKey);
    assert.equal(rel.status, 200);
    const byRole = Object.fromEntries(rel.body.backing.map((b: any) => [b.role, b.state]));
    assert.deepEqual(byRole, { av: "pending", livestream: "done", venue: "done" });
    assert.deepEqual(c.p.store.unfinished(), [r.body.rentalId], "unresolved obligation is durable");

    // Crash + restart of the composite while av is still down: nothing is lost.
    await c.restart();
    await c.p.reconciler.runOnce();
    assert.equal(c.p.store.get(r.body.rentalId)!.rec.obligations.find((o) => o.target === L.av.key)!.state, "pending");
    await prims.av.up();
    await c.p.reconciler.runOnce();
    const ob = c.p.store.get(r.body.rentalId)!.rec.obligations.find((o) => o.target === L.av.key)!;
    assert.equal(ob.state, "done");
    assert.match(ob.evidence!, /^released:/);
    assert.equal((await prims.av.view(L.av.componentRentalId!, L.av.renterKey)).state, "ENDED");
    assert.deepEqual(c.p.store.unfinished(), []);
  });

  test("backing unknown → access denied (fail closed); definitively lost → degraded, access revoked, refund owed", async () => {
    const c = await w.composite("event-production", comps());
    const r = await c.rent();
    const token = r.act!.body.accessToken as string;
    const L = links(c, r.body.rentalId);
    assert.equal((await c.operate(token, "av/power_on")).status, 200);
    const avOps = prims.av.ops.length;

    await prims.venue.down();
    const denied = await c.operate(token, "av/power_on");
    assert.equal(denied.status, 503);
    assert.equal(denied.body.error, "BACKING_UNVERIFIED");
    assert.equal(prims.av.ops.length, avOps, "nothing forwarded while any backing is unknown");
    assert.equal(c.p.store.get(r.body.rentalId)!.rec.state, "ACTIVE", "unknown is not loss");
    await prims.venue.up();
    assert.equal((await c.operate(token, "av/power_on")).status, 200);

    // Stale observation (older than obsWindow) is never used: every forward re-observes.
    w.clock.advance(c.cfg.composition.obsWindowSec + 1);
    assert.equal((await c.operate(token, "venue/unlock")).status, 200);

    // The venue rental ends at the provider (simulated by releasing it there).
    const ended = await fetch(`${prims.venue.url}/rentals/${L.venue.componentRentalId}/release`, {
      method: "POST",
      headers: { "X-Renter-Key": L.venue.renterKey },
    });
    assert.equal(ended.status, 200);
    const lost = await c.operate(token, "av/power_on");
    assert.equal(lost.status, 403);
    assert.equal(lost.body.error, "COMPONENT_NOT_ACTIVE");
    const rec = c.p.store.get(r.body.rentalId)!.rec;
    assert.equal(rec.state, "REFUND_DUE");
    assert.ok(rec.obligations.some((o) => o.kind === "refund_customer" && o.state === "open" && o.amount === "150000"));
    assert.equal((await c.operate(token, "av/power_on")).status, 403, "customer token revoked");
    const view = await c.view(r.body.rentalId, r.renterKey);
    assert.equal(view.error, "REFUND_OWED");
    assert.equal(view.composite.refund.liability, "150000");
  });

  test("crash mid-orchestration (after first component paid) → restart reconciles: no duplicate component payment, token delivered", async () => {
    let crashes = 0;
    const c = await w.composite("event-production", comps(), {
      faults: (point, info) => {
        if (point === "after_component_paid" && info.role === "av" && crashes++ === 0) throw new Error("simulated crash");
      },
    });
    const r = await c.rent();
    assert.equal(r.act!.res.status, 500, "process 'crashed' mid-orchestration");
    assert.deepEqual(settles(), [0, 1, 0], "only av paid before the crash (venue, av, livestream)");
    assert.equal(c.p.store.get(r.body.rentalId)!.rec.state, "ACQUIRING");

    await c.restart();
    await c.p.reconciler.runOnce();
    assert.equal(c.p.store.get(r.body.rentalId)!.rec.state, "ACTIVE");
    assert.deepEqual(settles(), [1, 1, 1], "no duplicate component payment");
    assert.equal(c.facilitator.settleCalls.length, 1, "customer paid once");
    // The customer retries activate with the same signed payment and receives the withheld token.
    const again = await c.activate(r.body.rentalId, r.renterKey, r.signed!.header);
    assert.equal(again.res.status, 200);
    assert.equal(typeof again.body.accessToken, "string");
    assert.equal((await c.operate(again.body.accessToken, "livestream/start_stream")).status, 200);
  });

  test("crash after a component payment was signed but before it was sent → restart resends the SAME payment once", async () => {
    let crashed = false;
    const c = await w.composite("event-production", comps(), {
      faults: (point, info) => {
        if (point === "after_component_payment_intent" && info.role === "livestream" && !crashed) {
          crashed = true;
          throw new Error("simulated crash");
        }
      },
    });
    const r = await c.rent();
    assert.equal(r.act!.res.status, 500);
    assert.deepEqual(settles(), [0, 1, 0], "av paid; livestream signed but not sent");
    const L = links(c, r.body.rentalId);
    const intentTx = L.livestream.paymentTxId;
    assert.ok(intentTx);
    await c.restart();
    await c.p.reconciler.runOnce();
    assert.equal(c.p.store.get(r.body.rentalId)!.rec.state, "ACTIVE");
    assert.deepEqual(settles(), [1, 1, 1]);
    assert.deepEqual(prims.livestream.facilitator.settleCalls, [intentTx], "the persisted payment, not a new signature");
  });

  test("crash while acquiring holds → restart completes the reservation idempotently (no duplicate holds)", async () => {
    let crashed = false;
    const c = await w.composite("event-production", comps(), {
      faults: (point, info) => {
        if (point === "after_component_reserved" && info.role === "av" && !crashed) {
          crashed = true;
          throw new Error("simulated crash");
        }
      },
    });
    const r = await c.reserve();
    assert.equal(r.res.status, 500);
    await c.restart();
    // The customer retries the same reservation (same idempotencyKey + renterKey).
    const again = await c.reserve(r.who, r.renterKey, r.idempotencyKey);
    assert.equal(again.res.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.rentalId, r.body.rentalId ?? again.body.rentalId);
    const L = links(c, again.body.rentalId);
    for (const role of ROLES) {
      assert.equal((await prims[role].view(L[role].componentRentalId!, L[role].renterKey)).state, "HELD");
      const rows = prims[role].inst.db.prepare("SELECT COUNT(*) AS n FROM rentals").get() as { n: number };
      assert.equal(rows.n, 1, `${role}: exactly one component rental`);
    }
  });

  test("component payment rejected after signing → UNKNOWN (not failed) → deadline → recovery → REFUND_DUE; refund never complete without evidence", async () => {
    const refunds = new MockRefunds();
    prims.livestream.facilitator.verifyImpl = async () => ({ isValid: false, invalidReason: "mock_rejected" });
    const c = await w.composite("event-production", comps(), { refunds });
    const r = await c.rent();
    // C3-P2-4: a rejection AFTER the component payment was signed is unknown, never definitive.
    assert.equal(r.act!.res.status, 202);
    assert.equal(r.act!.body.accessToken, undefined, "no access without backing");
    assert.equal(c.p.store.get(r.body.rentalId)!.rec.state, "ACQUIRING");
    // C3-P2-2: the acquisition deadline moves it to an explicit recovery path.
    w.clock.advance(c.cfg.composition.acquisitionDeadlineSec);
    await c.p.reconciler.runOnce();
    const act2 = await c.activate(r.body.rentalId, r.renterKey, r.signed!.header);
    assert.equal(act2.res.status, 409);
    assert.equal(act2.body.error, "COMPONENT_UNAVAILABLE");
    assert.deepEqual(act2.body.refund, { status: "owed", amount: "150000" });
    assert.equal(act2.body.accessToken, undefined);
    const L = links(c, r.body.rentalId);
    // av was paid before livestream failed: released. venue never paid: its hold cancelled.
    assert.equal((await prims.av.view(L.av.componentRentalId!, L.av.renterKey)).state, "ENDED");
    assert.ok(
      ["ENDED", "EXPIRED"].includes((await prims.venue.view(L.venue.componentRentalId!, L.venue.renterKey)).state),
      "unpaid venue hold ended",
    );
    assert.ok(["ENDED", "EXPIRED"].includes((await prims.livestream.view(L.livestream.componentRentalId!, L.livestream.renterKey)).state));
    assert.deepEqual(settles(), [0, 1, 0]);
    assert.equal(
      c.p.store.events(r.body.rentalId).filter((e) => e.event === "component.payment_intent").length,
      2,
      "av + livestream signed once each; never re-signed",
    );

    // Refund submitted, evidence unknown → still owed.
    let rec = c.p.store.get(r.body.rentalId)!.rec;
    assert.equal(rec.state, "REFUND_PENDING");
    assert.equal(refunds.submitted.length, 1);
    await c.p.reconciler.runOnce();
    rec = c.p.store.get(r.body.rentalId)!.rec;
    assert.equal(rec.state, "REFUND_PENDING");
    assert.equal(rec.obligations.find((o) => o.kind === "refund_customer")!.state, "open");
    assert.equal((await c.view(r.body.rentalId, r.renterKey)).composite.refund.liability, "150000");
    assert.equal(refunds.submitted.length, 1, "no second refund while the first is unresolved");

    refunds.evidence = "confirmed";
    await c.p.reconciler.runOnce();
    rec = c.p.store.get(r.body.rentalId)!.rec;
    assert.equal(rec.state, "REFUNDED");
    const ob = rec.obligations.find((o) => o.kind === "refund_customer")!;
    assert.equal(ob.state, "done");
    assert.equal(ob.evidence, refunds.submitted[0]);
    assert.equal((await c.view(r.body.rentalId, r.renterKey)).composite.refund.liability, "0");
  });

  test("default (manual) refund settlement keeps the refund owed and the obligation open", async () => {
    prims.av.facilitator.verifyImpl = async () => ({ isValid: false, invalidReason: "mock_rejected" });
    const c = await w.composite("event-production", comps());
    const r = await c.rent();
    assert.equal(r.act!.res.status, 202, "rejected after signing = unknown");
    w.clock.advance(c.cfg.composition.acquisitionDeadlineSec);
    await c.p.reconciler.runOnce();
    const rec = c.p.store.get(r.body.rentalId)!.rec;
    assert.equal(rec.state, "REFUND_DUE");
    assert.equal(rec.obligations.find((o) => o.kind === "refund_customer")!.state, "open");
    assert.deepEqual(c.p.store.unfinished(), [r.body.rentalId]);
  });

  test("resale permission is explicit: a component whose provider did not allow resale cannot be composed", async () => {
    const venue2 = await w.primitive("venue", (raw) => ({
      ...raw,
      providerId: "venue-noresale",
      catalog: raw.catalog.map(({ resaleAllowed: _drop, ...r }: any) => r),
    }));
    const res = (await (await fetch(`${venue2.url}/resources/room-01`)).json()) as any;
    assert.equal(res.resaleAllowed, false, "default is false");
    await assert.rejects(
      w.composite("event-production", { ...comps(), venue: { url: venue2.url, deviceUrl: venue2.deviceUrl } }),
      /RESALE_NOT_PERMITTED/,
    );
  });
});
