// PR #12 remediation (Gate C4-R): manifest binding (C4-P2-1) and state propagation (C4-P2-2)
// across two composite levels. Same topology as gate-c4.test.ts:
//
//   media-campaign (outer) ─┬─ event → event-production (inner) ─┬─ venue / av / livestream
//                           └─ ads   → ads (primitive)
//
// Real loopback HTTP, ordinary protocol at every hop, MOCK payments only, one FakeClock, no sleeps.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { signFor } from "../../rental-server/test/helpers.ts";
import { quoteHash } from "../src/catalog.ts";
import { type Composite, MockRefunds, type Primitive, World } from "./world.ts";

const LEAVES = ["venue", "av", "livestream", "ads"] as const;
type Leaf = (typeof LEAVES)[number];
const INNER_ROLES = ["venue", "av", "livestream"] as const;
/** A changed inner configuration: a different price is a different manifest (new manifestId). */
const CHANGED = { resourceOverrides: { price: "150001" } };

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
const deviceOps = () => Object.fromEntries(LEAVES.map((k) => [k, p[k].ops.length]));
const rentalsAt = (prim: Primitive) => (prim.inst.db.prepare("SELECT COUNT(*) AS n FROM rentals").get() as { n: number }).n;
const rentalsAtComposite = (c: Composite) => (c.p.db.prepare("SELECT COUNT(*) AS n FROM rentals").get() as { n: number }).n;
const linkOf = (c: Composite, rentalId: string, role: string) => c.p.store.get(rentalId)!.links.find((x) => x.role === role)!;
const eventsOf = (c: Composite, rentalId: string, name: string) => c.p.store.events(rentalId).filter((e) => e.event === name);
const innerManifestId = async (c: Composite) => ((await (await fetch(`${c.url}/resources/${c.resourceId}`)).json()) as any).manifestId;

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
    if (["REFUND_DUE", "REFUND_PENDING", "RECOVERY_REQUIRED"].includes(l.rec.state))
      assert.ok(unfinished.has(id), `${c.cfg.providerId}/${id}: refund owed but not tracked`);
  }
}

/** Every component of the outer rental has a release obligation (open, pending or done with evidence). */
function assertReleaseObligations(c: Composite, rentalId: string, roles: string[]) {
  const l = c.p.store.get(rentalId)!;
  for (const role of roles) {
    const key = l.links.find((x) => x.role === role)!.key;
    assert.ok(
      l.rec.obligations.some((o) => o.kind === "release_component" && o.target === key),
      `${role}: release obligation recorded`,
    );
  }
}

/** Outer fetch wrapper: optionally rewrites the inner composite's GET /rentals/:id body. */
function tamperable() {
  const t = { innerUrl: "", view: null as null | ((b: any) => any) };
  const fetchImpl: typeof fetch = async (input, init) => {
    const res = await fetch(input, init);
    const url = String(input instanceof Request ? input.url : input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (t.view && t.innerUrl && url.startsWith(t.innerUrl) && method === "GET" && /^\/rentals\/[^/]+$/.test(new URL(url).pathname)) {
      if (res.status !== 200) return res;
      const body = t.view(await res.json());
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }
    return res;
  };
  return { t, fetchImpl };
}

describe("PR #12 remediation — C4-P2-1 manifest binding", () => {
  test("the reservation is bound to the validated quote hash and inner manifestId", async () => {
    const inner = await buildInner();
    const outer = await buildOuter(inner);
    const r = await outer.reserve();
    assert.equal(r.res.status, 201, JSON.stringify(r.body));
    const ev = linkOf(outer, r.body.rentalId, "event");
    const ads = linkOf(outer, r.body.rentalId, "ads");
    const entry = outer.p.catalog.get(outer.resourceId)!;
    assert.equal(ev.boundManifestId, await innerManifestId(inner));
    assert.equal(ev.boundRefHash, quoteHash(entry.components.find((c) => c.role === "event")!.ref));
    assert.equal(ads.boundManifestId, null, "a primitive has no manifest to bind");
    assert.equal(ads.boundRefHash, quoteHash(entry.components.find((c) => c.role === "ads")!.ref));
  });

  test("inner manifest changes between discovery and reservation → MANIFEST_CHANGED, no hold, no payment", async () => {
    const inner = await buildInner();
    const outer = await buildOuter(inner);
    const before = await innerManifestId(inner);
    await inner.restart(CHANGED);
    assert.notEqual(await innerManifestId(inner), before, "the inner composite now publishes another manifest");

    const r = await outer.reserve();
    assert.equal(r.res.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.error, "MANIFEST_CHANGED");
    assert.equal(r.body.component, "event");
    assert.equal(eventsOf(outer, r.body.rentalId, "component.binding_rejected")[0].detail.reason, "MANIFEST_CHANGED");
    // Nothing was reserved anywhere (the check runs before ANY component is reserved).
    assert.equal(rentalsAtComposite(inner), 0);
    for (const k of LEAVES) assert.equal(rentalsAt(p[k]), 0, `${k}: no hold`);
    const pay = await outer.activate(r.body.rentalId, r.renterKey);
    assert.notEqual(pay.res.status, 402, "no payment can be requested");
    assert.equal(outer.facilitator.verifyCalls.length + outer.facilitator.settleCalls.length, 0);
    assert.equal(inner.facilitator.settleCalls.length, 0);
    assert.deepEqual(settles(), { venue: 0, av: 0, livestream: 0, ads: 0 });
    assert.deepEqual(outer.p.store.unfinished(), []);
    assertNoLostObligation(outer);
  });

  test("inner provider restarts with the SAME manifest (between reserve and activate) → rental proceeds normally", async () => {
    const inner = await buildInner();
    const outer = await buildOuter(inner);
    const before = await innerManifestId(inner);
    const r = await outer.reserve();
    assert.equal(r.res.status, 201, JSON.stringify(r.body));
    const r402 = await fetch(`${outer.url}/rentals/${r.body.rentalId}/activate`, { method: "POST", headers: r.key });
    assert.equal(r402.status, 402);
    await inner.restart();
    assert.equal(await innerManifestId(inner), before);
    const s = await signFor(r402, r.who.keyB64, w.algod.url);
    const act = await outer.activate(r.body.rentalId, r.renterKey, s.header);
    assert.equal(act.res.status, 200, JSON.stringify(act.body));
    assert.equal((await outer.operate(act.body.accessToken, "event/venue/unlock")).status, 200);
    await inner.restart();
    assert.equal((await outer.operate(act.body.accessToken, "event/av/power_on")).status, 200, "restart with same manifest after ACTIVE");
    assert.deepEqual(settles(), { venue: 1, av: 1, livestream: 1, ads: 1 });
    assert.equal(inner.facilitator.settleCalls.length, 1);
    assert.equal(eventsOf(outer, r.body.rentalId, "component.binding_rejected").length, 0);
  });

  test("inner restarts with a CHANGED manifest after reservation (HELD) → inner never paid, refund owed, obligations kept", async () => {
    const inner = await buildInner();
    const outer = await buildOuter(inner);
    const r = await outer.reserve();
    assert.equal(r.res.status, 201, JSON.stringify(r.body));
    const r402 = await fetch(`${outer.url}/rentals/${r.body.rentalId}/activate`, { method: "POST", headers: r.key });
    await inner.restart(CHANGED);
    const s = await signFor(r402, r.who.keyB64, w.algod.url);
    const act = await outer.activate(r.body.rentalId, r.renterKey, s.header);
    assert.notEqual(act.res.status, 200, JSON.stringify(act.body));
    assert.equal(act.body.accessToken, undefined, "no access token");
    assert.equal(inner.facilitator.settleCalls.length, 0, "nothing signed for the changed inner composite");
    assert.deepEqual({ venue: settles().venue, av: settles().av, livestream: settles().livestream }, { venue: 0, av: 0, livestream: 0 });
    const rec = outer.p.store.get(r.body.rentalId)!.rec;
    assert.ok(["REFUND_DUE", "REFUND_PENDING"].includes(rec.state), rec.state);
    assert.ok(rec.obligations.some((o) => o.kind === "refund_customer" && o.amount === outer.cfg.resources[0].price));
    assertReleaseObligations(outer, r.body.rentalId, ["event", "ads"]);
    assert.equal(eventsOf(outer, r.body.rentalId, "component.binding_rejected")[0].detail.reason, "MANIFEST_CHANGED");
    // The inner hold and the (paid) ads rental are released with provider evidence.
    await outer.p.reconciler.runOnce();
    const ev = linkOf(outer, r.body.rentalId, "event");
    assert.ok(["ENDED", "EXPIRED"].includes((await inner.view(ev.componentRentalId!, ev.renterKey)).state));
    assert.equal((await outer.view(r.body.rentalId, r.renterKey)).composite.refund.liability, outer.cfg.resources[0].price);
    assertNoLostObligation(outer);
    assertNoLostObligation(inner);
  });

  test("inner restarts with a CHANGED manifest while ACTIVE → access denied (MANIFEST_CHANGED), refund owed, release obligations kept", async () => {
    const inner = await buildInner();
    const outer = await buildOuter(inner);
    const r = await outer.rent();
    assert.equal(r.act!.res.status, 200, JSON.stringify(r.act!.body));
    const token = r.act!.body.accessToken as string;
    await inner.restart(CHANGED);
    const ops = deviceOps();
    const o = await outer.operate(token, "event/venue/unlock");
    assert.equal(o.status, 403, JSON.stringify(o.body));
    assert.equal(o.body.error, "MANIFEST_CHANGED");
    assert.deepEqual(deviceOps(), ops, "nothing forwarded");
    assert.equal((await outer.operate(token, "ads/publish")).status, 403, "customer token revoked");
    const rec = outer.p.store.get(r.body.rentalId)!.rec;
    assert.ok(["REFUND_DUE", "REFUND_PENDING"].includes(rec.state), rec.state);
    assertReleaseObligations(outer, r.body.rentalId, ["event", "ads"]);
    assert.equal(outer.facilitator.settleCalls.length, 1, "customer paid once");
    assert.equal(inner.facilitator.settleCalls.length, 1, "inner paid once, never again");
    assertNoLostObligation(outer);
    assertNoLostObligation(inner);
  });
});

describe("PR #12 remediation — C4-P2-2 state propagation (polling, fail closed)", () => {
  test("inner composite unreachable → outer denies access (503), stays ACTIVE, recovers when the inner is back", async () => {
    const inner = await buildInner();
    const outer = await buildOuter(inner);
    const r = await outer.rent();
    const token = r.act!.body.accessToken as string;
    const ops = deviceOps();
    await inner.down();
    for (const op of ["event/venue/unlock", "ads/publish"]) {
      const o = await outer.operate(token, op);
      assert.equal(o.status, 503, `${op}: ${JSON.stringify(o.body)}`);
    }
    await outer.p.reconciler.runOnce();
    assert.equal(outer.p.store.get(r.body.rentalId)!.rec.state, "ACTIVE", "unknown is not loss: no false refund");
    assert.deepEqual(deviceOps(), ops, "nothing forwarded while the inner state is unknown");
    await inner.up();
    assert.equal((await outer.operate(token, "event/venue/unlock")).status, 200);
  });

  test("a leaf below the inner composite becomes unknown → access through the outer is denied", async () => {
    const inner = await buildInner();
    const outer = await buildOuter(inner);
    const r = await outer.rent();
    const token = r.act!.body.accessToken as string;
    const ops = deviceOps();
    await p.venue.down();
    const o = await outer.operate(token, "event/av/power_on");
    assert.notEqual(o.status, 200, JSON.stringify(o.body));
    assert.deepEqual(deviceOps(), ops, "no device reached");
    await p.venue.up();
    assert.equal((await outer.operate(token, "event/av/power_on")).status, 200);
  });

  test("inner view inconsistent (manifestId mismatch, or composite not ACTIVE under an ACTIVE rental) → fail closed", async () => {
    const inner = await buildInner();
    const { t, fetchImpl } = tamperable();
    const outer = await buildOuter(inner, { fetchImpl });
    t.innerUrl = inner.url;
    const r = await outer.rent();
    assert.equal(r.act!.res.status, 200, JSON.stringify(r.act!.body));
    const token = r.act!.body.accessToken as string;
    const ops = deviceOps();

    // (a) The inner rental claims another manifest: unverifiable → 503, no state change.
    t.view = (b) => ({ ...b, composite: { ...b.composite, manifestId: "0".repeat(64) } });
    assert.equal((await outer.operate(token, "event/venue/unlock")).status, 503);
    assert.equal(outer.p.store.get(r.body.rentalId)!.rec.state, "ACTIVE");
    // (b) No composite section at all for a bound composite component → unverifiable.
    t.view = (b) => ({ ...b, composite: undefined });
    assert.equal((await outer.operate(token, "ads/publish")).status, 503);
    assert.deepEqual(deviceOps(), ops);

    // (c) The inner composite reports RECOVERY_REQUIRED while its rental still reads ACTIVE → backing lost.
    t.view = (b) => ({ ...b, composite: { ...b.composite, state: "RECOVERY_REQUIRED" } });
    const o = await outer.operate(token, "event/venue/unlock");
    assert.equal(o.status, 403, JSON.stringify(o.body));
    assert.equal(o.body.error, "COMPONENT_NOT_ACTIVE");
    assert.deepEqual(deviceOps(), ops, "nothing forwarded");
    const rec = outer.p.store.get(r.body.rentalId)!.rec;
    assert.ok(["REFUND_DUE", "REFUND_PENDING"].includes(rec.state), rec.state);
    assertReleaseObligations(outer, r.body.rentalId, ["event", "ads"]);
    t.view = null;
    assertNoLostObligation(outer);
  });

  test("inner moves to REFUND_DUE without customer traffic → outer reconcile reflects it, denies access, never reports a refund it cannot prove", async () => {
    const innerRefunds = new MockRefunds();
    const outerRefunds = new MockRefunds();
    const inner = await buildInner({ refunds: innerRefunds });
    const outer = await buildOuter(inner, { refunds: outerRefunds });
    const r = await outer.rent();
    assert.equal(r.act!.res.status, 200, JSON.stringify(r.act!.body));
    const token = r.act!.body.accessToken as string;
    const ev = linkOf(outer, r.body.rentalId, "event");
    const venueL = linkOf(inner, ev.componentRentalId!, "venue");
    await fetch(`${p.venue.url}/rentals/${venueL.componentRentalId}/release`, {
      method: "POST",
      headers: { "X-Renter-Key": venueL.renterKey },
    });

    // Inner polling (reconcile of an ACTIVE composite) detects the lost leaf on its own.
    await inner.p.reconciler.runOnce();
    const innerState = inner.p.store.get(ev.componentRentalId!)!.rec.state;
    assert.ok(["REFUND_DUE", "REFUND_PENDING"].includes(innerState), innerState);

    // Outer polling reflects it one reconcile later, with no forward in between.
    const ops = deviceOps();
    await outer.p.reconciler.runOnce();
    let rec = outer.p.store.get(r.body.rentalId)!.rec;
    assert.ok(["REFUND_DUE", "REFUND_PENDING"].includes(rec.state), rec.state);
    const view = await outer.view(r.body.rentalId, r.renterKey);
    assert.equal(view.composite.refund.liability, outer.cfg.resources[0].price);
    assert.equal(view.composite.components.find((c: any) => c.role === "event").innerComposite, innerState);
    assert.equal((await outer.operate(token, "event/av/power_on")).status, 403);
    assert.deepEqual(deviceOps(), ops);
    assertReleaseObligations(outer, r.body.rentalId, ["event", "ads"]);

    // The INNER refund completes (it refunds the outer composite)…
    innerRefunds.evidence = "confirmed";
    await inner.p.reconciler.runOnce();
    assert.equal(inner.p.store.get(ev.componentRentalId!)!.rec.state, "REFUNDED");
    // …but the OUTER customer refund is not complete without its OWN evidence.
    await outer.p.reconciler.runOnce();
    rec = outer.p.store.get(r.body.rentalId)!.rec;
    assert.notEqual(rec.state, "REFUNDED", "no refund completion inferred from the inner level");
    assert.equal((await outer.view(r.body.rentalId, r.renterKey)).composite.refund.liability, outer.cfg.resources[0].price);
    assert.ok(outer.p.store.unfinished().includes(r.body.rentalId));
    outerRefunds.evidence = "confirmed";
    await outer.p.reconciler.runOnce();
    rec = outer.p.store.get(r.body.rentalId)!.rec;
    assert.equal(rec.state, "REFUNDED");
    assert.equal(outerRefunds.prepared.length, 1, "one outer refund intent");
    assert.equal(innerRefunds.prepared.length, 1, "one inner refund intent");
    assert.equal(rec.refundTxId, outerRefunds.prepared[0]);
    assertNoLostObligation(outer);
    assertNoLostObligation(inner);
  });
});
