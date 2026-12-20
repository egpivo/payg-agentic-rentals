// Gate C4 acceptance (Task 007.4): Rentals of Rentals, depth two. The SAME Composite Provider
// implementation serves both levels; the hierarchy exists only in configuration:
//
//   media-campaign (outer composite)
//     ├─ event  → event-production (inner composite)
//     │            ├─ venue      (primitive)
//     │            ├─ av         (primitive)
//     │            └─ livestream (primitive)
//     └─ ads    → ads (primitive)
//
// Real loopback HTTP, ordinary rental protocol at every hop, MOCK payments only (MockFacilitator +
// MockChain per provider, local mock algod), one FakeClock, no sleeps.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { silentLogger } from "@payg/rental-server";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { newKey, newRenterKey, signFor } from "../../rental-server/test/helpers.ts";
import { parseCompositeConfig } from "../src/config.ts";
import { createCompositeProvider } from "../src/instance.ts";
import { type Composite, type Primitive, World } from "./world.ts";

const LEAVES = ["venue", "av", "livestream", "ads"] as const;
type Leaf = (typeof LEAVES)[number];
const INNER_ROLES = ["venue", "av", "livestream"] as const;

let w: World;
let p: Record<Leaf, Primitive>;

beforeEach(async () => {
  w = await new World().init();
  p = {
    venue: await w.primitive("venue"),
    av: await w.primitive("av"),
    livestream: await w.primitive("livestream"),
    ads: await w.primitive("ads"),
  };
});
afterEach(() => w.close());

const innerComps = () => Object.fromEntries(INNER_ROLES.map((r) => [r, { url: p[r].url, deviceUrl: p[r].deviceUrl }]));
const buildInner = (opts: Parameters<World["composite"]>[2] = {}) => w.composite("event-production", innerComps(), opts);
const buildOuter = (inner: Composite, opts: Parameters<World["composite"]>[2] = {}) =>
  w.composite(
    "media-campaign",
    { event: { url: inner.url, deviceUrl: inner.deviceUrl }, ads: { url: p.ads.url, deviceUrl: p.ads.deviceUrl } },
    opts,
  );
const settles = () => Object.fromEntries(LEAVES.map((k) => [k, p[k].facilitator.settleCalls.length]));
const rentalsAt = (prim: Primitive) => (prim.inst.db.prepare("SELECT COUNT(*) AS n FROM rentals").get() as { n: number }).n;
const rentalsAtComposite = (c: Composite) => (c.p.db.prepare("SELECT COUNT(*) AS n FROM rentals").get() as { n: number }).n;
const linkOf = (c: Composite, rentalId: string, role: string) => c.p.store.get(rentalId)!.links.find((x) => x.role === role)!;

/** Every obligation that exists is either done with evidence or still durably tracked as unfinished. */
function assertNoLostObligation(c: Composite) {
  const unfinished = new Set(c.p.store.unfinished());
  const rows = c.p.db.prepare("SELECT rental_id AS id FROM rentals").all() as { id: string }[];
  for (const { id } of rows) {
    const l = c.p.store.get(id);
    if (!l) continue;
    for (const o of l.rec.obligations) {
      if (o.state === "done") assert.ok(o.evidence, `${c.cfg.providerId}/${id}: obligation ${o.id} done without evidence`);
      else assert.ok(unfinished.has(id), `${c.cfg.providerId}/${id}: open obligation ${o.id} not tracked as unfinished`);
    }
    if (l.rec.state === "REFUND_DUE" || l.rec.state === "REFUND_PENDING")
      assert.ok(unfinished.has(id), `${c.cfg.providerId}/${id}: refund owed but not tracked`);
  }
}

describe("Gate C4 — Rentals of Rentals, depth two (mock payments)", () => {
  test("1–5: discovery + reservation via the ordinary protocol, recursive acquisition, nested windows, two-level forwarding, release to every primitive", async () => {
    const inner = await buildInner();
    const outer = await buildOuter(inner);

    // (1) Discovery: same GET /resources/:id as for a primitive; composite metadata describes depth 2.
    const res = (await (await fetch(`${outer.url}/resources/${outer.resourceId}`)).json()) as any;
    assert.equal(res.kind, "composite");
    assert.equal(res.depth, 2);
    assert.equal(res.leaves, 4);
    assert.ok(res.operations.includes("event/venue/unlock"));
    assert.ok(res.operations.includes("event/av/power_on"));
    assert.ok(res.operations.includes("event/livestream/start_stream"));
    assert.ok(res.operations.includes("ads/publish"));

    // (1) Reservation: POST /rentals → POST activate (402) → signed payment → 200, exactly like a primitive.
    const r = await outer.reserve();
    assert.equal(r.res.status, 201, JSON.stringify(r.body));
    const r402 = await fetch(`${outer.url}/rentals/${r.body.rentalId}/activate`, { method: "POST", headers: r.key });
    assert.equal(r402.status, 402);
    const req = decodePaymentRequiredHeader(r402.headers.get("PAYMENT-REQUIRED")!).accepts[0];
    assert.equal(req.payTo, outer.cfg.payTo);
    assert.equal(req.amount, outer.cfg.resources[0].price);
    assert.deepEqual(settles(), { venue: 0, av: 0, livestream: 0, ads: 0 }, "nothing paid before the customer");
    assert.equal(inner.facilitator.settleCalls.length, 0);

    // (2) Recursive acquisition at reservation: every provider holds exactly one rental (HELD) for this customer rental.
    const ev = linkOf(outer, r.body.rentalId, "event");
    const adsL = linkOf(outer, r.body.rentalId, "ads");
    assert.equal((await inner.view(ev.componentRentalId!, ev.renterKey)).state, "HELD");
    assert.equal(rentalsAtComposite(inner), 1, "inner composite holds exactly one rental");
    const innerLinks = Object.fromEntries(INNER_ROLES.map((role) => [role, linkOf(inner, ev.componentRentalId!, role)]));
    for (const role of INNER_ROLES) {
      assert.equal((await p[role].view(innerLinks[role].componentRentalId!, innerLinks[role].renterKey)).state, "HELD", role);
    }
    assert.equal((await p.ads.view(adsL.componentRentalId!, adsL.renterKey)).state, "HELD");
    for (const k of LEAVES) assert.equal(rentalsAt(p[k]), 1, `${k}: exactly one rental`);

    // (3a) Hold windows nest: outer customer hold < inner customer hold < every leaf hold.
    const innerHeld = await inner.view(ev.componentRentalId!, ev.renterKey);
    assert.ok(r.body.holdUntil < innerHeld.holdUntil, "outer hold nested inside the inner hold");
    for (const role of INNER_ROLES) {
      const v = await p[role].view(innerLinks[role].componentRentalId!, innerLinks[role].renterKey);
      assert.ok(innerHeld.holdUntil < v.holdUntil, `${role}: inner hold nested inside the leaf hold`);
    }
    assert.ok(r.body.holdUntil < (await p.ads.view(adsL.componentRentalId!, adsL.renterKey)).holdUntil);

    const s = await signFor(r402, r.who.keyB64, w.algod.url);
    const act = await outer.activate(r.body.rentalId, r.renterKey, s.header);
    assert.equal(act.res.status, 200, JSON.stringify(act.body));
    const token = act.body.accessToken as string;
    assert.deepEqual(settles(), { venue: 1, av: 1, livestream: 1, ads: 1 }, "each leaf paid exactly once");
    assert.equal(inner.facilitator.settleCalls.length, 1, "inner composite paid exactly once (by the outer composite)");
    assert.equal(outer.facilitator.settleCalls.length, 1, "customer paid exactly once");
    assert.equal(rentalsAtComposite(inner), 1);
    for (const k of LEAVES) assert.equal(rentalsAt(p[k]), 1, `${k}: still exactly one rental`);

    // (3b) Access windows nest with skew margins at both levels: outer + skew ≤ inner; inner + skew ≤ leaf.
    const skewO = outer.cfg.composition.skewSec;
    const skewI = inner.cfg.composition.skewSec;
    const innerView = await inner.view(ev.componentRentalId!, ev.renterKey);
    assert.equal(innerView.state, "ACTIVE");
    assert.equal(act.body.rental.exclusiveUntil - act.body.rental.activatedAt, outer.cfg.resources[0].durationSec);
    assert.ok(act.body.rental.exclusiveUntil + skewO <= innerView.exclusiveUntil, "outer ⊆ inner (with skew)");
    assert.ok(act.body.rental.activatedAt >= innerView.activatedAt, "outer starts no earlier than inner");
    for (const role of INNER_ROLES) {
      const v = await p[role].view(innerLinks[role].componentRentalId!, innerLinks[role].renterKey);
      assert.equal(v.state, "ACTIVE", role);
      assert.ok(innerView.exclusiveUntil + skewI <= v.exclusiveUntil, `${role}: inner ⊆ leaf (with skew)`);
      assert.ok(innerView.activatedAt >= v.activatedAt, `${role}: inner starts no earlier than leaf`);
      assert.ok(act.body.rental.exclusiveUntil + skewO + skewI <= v.exclusiveUntil, `${role}: outer ⊆ leaf transitively`);
    }
    const adsView = await p.ads.view(adsL.componentRentalId!, adsL.renterKey);
    assert.ok(act.body.rental.exclusiveUntil + skewO <= adsView.exclusiveUntil, "outer ⊆ ads (with skew)");

    // (4) Operation forwarding across both levels reaches each primitive device with ITS rental.
    for (const [path, leaf, op] of [
      ["event/venue/unlock", "venue", "unlock"],
      ["event/av/power_on", "av", "power_on"],
      ["event/livestream/start_stream", "livestream", "start_stream"],
    ] as const) {
      const o = await outer.operate(token, path);
      assert.equal(o.status, 200, JSON.stringify(o.body));
      assert.equal(o.body.component, "event");
      assert.equal(o.body.result.component, leaf, "inner composite routed to the leaf");
      assert.deepEqual(p[leaf].ops.at(-1), {
        resourceId: p[leaf].resourceId,
        rentalId: innerLinks[leaf].componentRentalId,
        op,
      });
    }
    const ads = await outer.operate(token, "ads/publish");
    assert.equal(ads.status, 200, JSON.stringify(ads.body));
    assert.deepEqual(p.ads.ops.at(-1), { resourceId: p.ads.resourceId, rentalId: adsL.componentRentalId, op: "publish" });
    assert.equal((await outer.operate(token, "event/venue/power_on")).status, 422, "op not offered two levels down");

    // (5) Release propagates outer → inner → every primitive.
    const rel = await outer.release(r.body.rentalId, r.renterKey);
    assert.equal(rel.status, 200);
    assert.ok(rel.body.backing.every((b: any) => b.state === "done"));
    assert.equal((await inner.view(ev.componentRentalId!, ev.renterKey)).state, "ENDED");
    for (const role of INNER_ROLES)
      assert.equal((await p[role].view(innerLinks[role].componentRentalId!, innerLinks[role].renterKey)).state, "ENDED", role);
    assert.equal((await p.ads.view(adsL.componentRentalId!, adsL.renterKey)).state, "ENDED");
    assert.equal((await outer.operate(token, "event/venue/unlock")).status, 403, "customer token revoked");
    assert.deepEqual(outer.p.store.unfinished(), []);
    assert.deepEqual(inner.p.store.unfinished(), []);
    assertNoLostObligation(outer);
    assertNoLostObligation(inner);
  });

  test("6a: cycle rejected over HTTP at manifest validation (A includes B which includes A); no holds taken", async () => {
    const a = await buildInner(); // A = event-production
    const b = await buildOuter(a, { resourceOverrides: { resaleAllowed: true } }); // B = media-campaign ⊃ A
    // A is reconfigured (same canonical identity: same publicUrl + payTo) to also include B.
    const raw = structuredClone(a.cfg) as any;
    raw.resources[0].components.push({
      role: "campaign",
      providerUrl: b.url,
      accessUrl: b.deviceUrl,
      resourceId: b.resourceId,
      durationSec: b.cfg.resources[0].durationSec,
    });
    const { introspectSecret, source: _s, ...file } = raw;
    const cfg = parseCompositeConfig({ ...file, dbPath: `${a.cfg.dbPath}-cyclic` }, { [file.introspectSecretEnv]: introspectSecret });
    await assert.rejects(
      createCompositeProvider(cfg, {
        facilitator: a.facilitator,
        chain: a.chain,
        clock: w.clock.now,
        log: silentLogger,
        algodUrl: w.algod.url,
      }),
      /CYCLE/,
    );
    for (const k of LEAVES) assert.equal(rentalsAt(p[k]), 0, `${k}: no hold taken`);
    assert.equal(rentalsAtComposite(a), 0);
    assert.equal(rentalsAtComposite(b), 0);
  });

  test("6b: depth limit — a third composite level is rejected at discovery (DEPTH_EXCEEDED); no holds taken", async () => {
    const inner = await buildInner();
    const outer = await buildOuter(inner, { resourceOverrides: { resaleAllowed: true } });
    const level3 = (raw: any) => ({
      ...raw,
      providerId: "level-three",
      resources: [
        {
          ...raw.resources[0],
          resourceId: "level-three-01",
          durationSec: 120,
          holdSec: 10,
          components: [
            { ...raw.resources[0].components[0], resourceId: outer.resourceId, durationSec: outer.cfg.resources[0].durationSec },
          ],
        },
      ],
    });
    await assert.rejects(
      w.composite("media-campaign", { event: { url: outer.url, deviceUrl: outer.deviceUrl } }, { patch: level3 }),
      /DEPTH_EXCEEDED/,
    );
    for (const k of LEAVES) assert.equal(rentalsAt(p[k]), 0, `${k}: no hold taken`);
  });

  test("7: a leaf lost during ACTIVE → inner REFUND_DUE, outer fails closed and records its own refund obligation", async () => {
    const inner = await buildInner();
    const outer = await buildOuter(inner);
    const r = await outer.rent();
    assert.equal(r.act!.res.status, 200, JSON.stringify(r.act!.body));
    const token = r.act!.body.accessToken as string;
    const ev = linkOf(outer, r.body.rentalId, "event");
    const venueL = linkOf(inner, ev.componentRentalId!, "venue");
    assert.equal((await outer.operate(token, "event/venue/unlock")).status, 200);
    const venueOps = p.venue.ops.length;

    // The venue rental ends at its provider (the leaf becomes unavailable).
    const ended = await fetch(`${p.venue.url}/rentals/${venueL.componentRentalId}/release`, {
      method: "POST",
      headers: { "X-Renter-Key": venueL.renterKey },
    });
    assert.equal(ended.status, 200);

    // Any access through the outer composite now fails closed: nothing reaches any device.
    const avOps = p.av.ops.length;
    const first = await outer.operate(token, "event/av/power_on");
    assert.notEqual(first.status, 200, JSON.stringify(first.body));
    assert.equal(p.av.ops.length, avOps, "nothing forwarded to av");
    const second = await outer.operate(token, "ads/publish");
    assert.equal(second.status, 403, JSON.stringify(second.body));
    assert.equal(p.venue.ops.length, venueOps);

    await inner.p.reconciler.runOnce();
    await outer.p.reconciler.runOnce();
    const innerRec = inner.p.store.get(ev.componentRentalId!)!.rec;
    assert.equal(innerRec.state, "REFUND_DUE");
    assert.ok(
      innerRec.obligations.some((o) => o.kind === "refund_customer" && o.state === "open" && o.amount === inner.cfg.resources[0].price),
    );
    const outerRec = outer.p.store.get(r.body.rentalId)!.rec;
    assert.equal(outerRec.state, "REFUND_DUE");
    assert.ok(
      outerRec.obligations.some((o) => o.kind === "refund_customer" && o.state === "open" && o.amount === outer.cfg.resources[0].price),
    );
    // Surviving backing is released at both levels (the outer releases ads; the inner releases av + livestream).
    const adsL = linkOf(outer, r.body.rentalId, "ads");
    assert.equal((await p.ads.view(adsL.componentRentalId!, adsL.renterKey)).state, "ENDED");
    for (const role of ["av", "livestream"] as const) {
      const l = linkOf(inner, ev.componentRentalId!, role);
      assert.equal((await p[role].view(l.componentRentalId!, l.renterKey)).state, "ENDED", role);
    }
    assert.equal((await outer.view(r.body.rentalId, r.renterKey)).composite.refund.liability, outer.cfg.resources[0].price);
    assert.ok(outer.p.store.unfinished().includes(r.body.rentalId), "outer refund obligation durable");
    assert.ok(inner.p.store.unfinished().includes(ev.componentRentalId!), "inner refund obligation durable");
    assertNoLostObligation(outer);
    assertNoLostObligation(inner);
  });

  test("8a: crash of the OUTER composite mid-orchestration (inner paid, ads not yet) → restart reconciles, no duplicate payment at any level", async () => {
    const inner = await buildInner();
    let crashed = false;
    const outer = await buildOuter(inner, {
      faults: (point, info) => {
        if (point === "after_component_paid" && info.role === "event" && !crashed) {
          crashed = true;
          throw new Error("simulated crash");
        }
      },
    });
    const r = await outer.rent();
    assert.equal(r.act!.res.status, 500, "outer 'crashed' mid-orchestration");
    assert.equal(inner.facilitator.settleCalls.length, 1);
    assert.equal(outer.p.store.get(r.body.rentalId)!.rec.state, "ACQUIRING");

    await outer.restart();
    await outer.p.reconciler.runOnce();
    assert.equal(outer.p.store.get(r.body.rentalId)!.rec.state, "ACTIVE");
    assert.deepEqual(settles(), { venue: 1, av: 1, livestream: 1, ads: 1 }, "no duplicate leaf payment");
    assert.equal(inner.facilitator.settleCalls.length, 1, "inner composite not paid twice");
    assert.equal(outer.facilitator.settleCalls.length, 1, "customer paid once");
    for (const k of LEAVES) assert.equal(rentalsAt(p[k]), 1, `${k}: exactly one rental`);
    assert.equal(rentalsAtComposite(inner), 1);
    const again = await outer.activate(r.body.rentalId, r.renterKey, r.signed!.header);
    assert.equal(again.res.status, 200, JSON.stringify(again.body));
    assert.equal((await outer.operate(again.body.accessToken, "event/livestream/start_stream")).status, 200);
    assert.equal((await outer.operate(again.body.accessToken, "ads/publish")).status, 200);
    assertNoLostObligation(outer);
    assertNoLostObligation(inner);
  });

  test("8b: crash of the INNER composite mid-orchestration (one leaf paid) → restarts reconcile both levels, no duplicate payment at any level", async () => {
    let crashed = false;
    const inner = await buildInner({
      faults: (point, info) => {
        if (point === "after_component_paid" && info.role === "av" && !crashed) {
          crashed = true;
          throw new Error("simulated crash");
        }
      },
    });
    const outer = await buildOuter(inner);
    const r = await outer.rent();
    // PR #11 C3-P2-4: a non-success AFTER the outer signed its payment to the inner is UNKNOWN:
    // the outer answers 202 (still acquiring), never 409/REFUND_DUE, and never re-signs.
    assert.equal(r.act!.res.status, 202, JSON.stringify(r.act!.body));
    assert.equal(r.act!.body.accessToken, undefined);
    const ev = linkOf(outer, r.body.rentalId, "event");
    const outerRec = outer.p.store.get(r.body.rentalId)!.rec;
    assert.equal(outerRec.state, "ACQUIRING");
    assert.equal(outerRec.components.find((c) => c.key === ev.key)!.paymentStatus, "unknown");
    assert.equal(outerRec.obligations.filter((o) => o.kind === "refund_customer").length, 0, "no refund decided on an unknown outcome");
    assert.equal(inner.p.store.get(ev.componentRentalId!)!.rec.state, "ACQUIRING");
    assert.equal(inner.facilitator.settleCalls.length, 1, "outer paid the inner composite once");
    assert.equal(settles().av, 1);

    await inner.restart();
    await inner.p.reconciler.runOnce();
    assert.equal(inner.p.store.get(ev.componentRentalId!)!.rec.state, "ACTIVE");
    await outer.restart();
    await outer.p.reconciler.runOnce();
    assert.equal(outer.p.store.get(r.body.rentalId)!.rec.state, "ACTIVE");
    assert.deepEqual(settles(), { venue: 1, av: 1, livestream: 1, ads: 1 }, "no duplicate leaf payment");
    assert.equal(inner.facilitator.settleCalls.length, 1, "inner composite paid once");
    assert.equal(outer.facilitator.settleCalls.length, 1, "customer paid once");
    for (const k of LEAVES) assert.equal(rentalsAt(p[k]), 1, `${k}: exactly one rental`);
    assert.equal(rentalsAtComposite(inner), 1);
    const again = await outer.activate(r.body.rentalId, r.renterKey, r.signed!.header);
    assert.equal(again.res.status, 200, JSON.stringify(again.body));
    assert.equal((await outer.operate(again.body.accessToken, "event/av/power_on")).status, 200);
    assertNoLostObligation(outer);
    assertNoLostObligation(inner);
  });

  test("9: a leaf hold fails at reservation → refused at both levels, no payment anywhere, every acquired hold released", async () => {
    // Someone else holds the livestream slot directly.
    const occ = await fetch(`${p.livestream.url}/rentals`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Renter-Key": newRenterKey() },
      body: JSON.stringify({ resourceId: p.livestream.resourceId, durationSec: 300, payer: newKey().address, idempotencyKey: "other" }),
    });
    assert.equal(occ.status, 201);
    const inner = await buildInner();
    const outer = await buildOuter(inner);
    const r = await outer.reserve();
    assert.equal(r.res.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.error, "COMPONENT_UNAVAILABLE");
    assert.ok(r.body.unavailable.includes("event"));

    // Inner: its acquired holds (venue, av) were released.
    const ev = linkOf(outer, r.body.rentalId, "event");
    assert.equal(ev.componentRentalId, null, "inner refused the reservation: the outer holds no inner rental");
    const innerRentalId = (inner.p.db.prepare("SELECT rental_id AS id FROM rentals").get() as { id: string }).id;
    assert.equal(rentalsAtComposite(inner), 1);
    for (const role of ["venue", "av"] as const) {
      const l = linkOf(inner, innerRentalId, role);
      assert.equal(rentalsAt(p[role]), 1, `${role}: one hold was acquired`);
      assert.equal((await p[role].view(l.componentRentalId!, l.renterKey)).endReason, "cancelled", `${role} hold released`);
    }
    // Outer: the ads hold it acquired was released.
    const adsL = linkOf(outer, r.body.rentalId, "ads");
    assert.ok(adsL.componentRentalId, "ads hold had been acquired");
    assert.equal((await p.ads.view(adsL.componentRentalId!, adsL.renterKey)).endReason, "cancelled", "ads hold released");

    // No customer payment is possible; nothing was paid at any level.
    const pay = await outer.activate(r.body.rentalId, r.renterKey);
    assert.notEqual(pay.res.status, 402);
    assert.equal(outer.facilitator.verifyCalls.length + outer.facilitator.settleCalls.length, 0);
    assert.equal(inner.facilitator.verifyCalls.length + inner.facilitator.settleCalls.length, 0);
    assert.deepEqual(settles(), { venue: 0, av: 0, livestream: 0, ads: 0 });
    assert.deepEqual(outer.p.store.unfinished(), []);
    assert.deepEqual(inner.p.store.unfinished(), []);
    assertNoLostObligation(outer);
    assertNoLostObligation(inner);
  });
});
