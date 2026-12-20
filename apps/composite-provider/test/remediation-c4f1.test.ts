// Owner Decision 3 — C4-F1: manifest / quote / reservation-commitment separation (PR #12).
//
//  - Composition MANIFEST: material identity (components, providers, structure, roles, resale
//    permission, nested material hashes) → manifestHash. A material change invalidates earlier
//    authorizations and refuses new reservations.
//  - Component QUOTE: price, currency, quoteId, expiry. A harmless update (same price, valid) is
//    accepted; a total-price change before payment needs a renewed customer authorization; an
//    expired quote is never reused.
//  - RESERVATION COMMITMENT: manifestHash + component quote hashes + agreed price + customer
//    authorization, persisted in the journal. After payment the manifest and price never change
//    silently: a higher component price is never paid (→ refund); a lower one is paid, the customer
//    price stays the committed price.
//
// Real loopback HTTP, ordinary protocol at every hop, MOCK payments only, one FakeClock, no sleeps.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { json, newKey, newRenterKey, signFor } from "../../rental-server/test/helpers.ts";
import { type Composite, type Primitive, World } from "./world.ts";

const ROLES = ["venue", "av", "livestream"] as const;
type Role = (typeof ROLES)[number];

let w: World;
let p: Record<Role, Primitive>;

beforeEach(async () => {
  w = await new World().init();
  p = { venue: await w.primitive("venue"), av: await w.primitive("av"), livestream: await w.primitive("livestream") };
});
afterEach(() => w.close());

const comps = () => Object.fromEntries(ROLES.map((r) => [r, { url: p[r].url, deviceUrl: p[r].deviceUrl }]));
/** Cost-plus composite: customer price = sum of component quotes + markup. */
const costPlus = (markup = "10000") => ({
  patch: (raw: any) => ({
    ...raw,
    resources: raw.resources.map(({ price: _price, ...r }: any) => ({ ...r, markup })),
  }),
});
const settles = () => ROLES.map((r) => p[r].facilitator.settleCalls.length);
const rentalsAt = (x: Primitive) => (x.inst.db.prepare("SELECT COUNT(*) AS n FROM rentals").get() as { n: number }).n;
const customerRentals = (c: Composite) => (c.p.db.prepare("SELECT COUNT(*) AS n FROM rentals").get() as { n: number }).n;
const events = (c: Composite, id: string | null, name: string) =>
  (id === null
    ? (c.p.store.db.prepare("SELECT event, detail FROM composite_events WHERE rental_id IS NULL ORDER BY id").all() as any[]).map((r) => ({
        event: r.event,
        detail: r.detail ? JSON.parse(r.detail) : null,
      }))
    : c.p.store.events(id)
  ).filter((e) => e.event === name);
const intents = (c: Composite, id: string) => events(c, id, "component.payment_intent");

async function published(c: Composite) {
  return (await (await fetch(`${c.url}/resources/${c.resourceId}`)).json()) as any;
}

/** Customer reserve that may name the quote it authorizes. */
async function reserveWith(c: Composite, quoteId?: string) {
  const who = newKey();
  const renterKey = newRenterKey();
  const res = await fetch(
    `${c.url}/rentals`,
    json(
      {
        resourceId: c.resourceId,
        durationSec: c.cfg.resources[0].durationSec,
        payer: who.address,
        idempotencyKey: `c4f1-${Math.random()}`,
        ...(quoteId ? { quoteId } : {}),
      },
      { "X-Renter-Key": renterKey, "X-Agent-Ref": "customer-agent" },
    ),
  );
  return { res, body: (await res.json()) as any, who, renterKey, key: { "X-Renter-Key": renterKey } };
}

async function payAndActivate(c: Composite, r: Awaited<ReturnType<typeof reserveWith>>) {
  const r402 = await fetch(`${c.url}/rentals/${r.body.rentalId}/activate`, { method: "POST", headers: r.key });
  assert.equal(r402.status, 402);
  const signed = await signFor(r402.clone(), r.who.keyB64, w.algod.url);
  const req = JSON.parse(Buffer.from(r402.headers.get("PAYMENT-REQUIRED")!, "base64").toString("utf8")).accepts[0];
  const act = await c.activate(r.body.rentalId, r.renterKey, signed.header);
  return { amount: req.amount as string, act, signed };
}

/** Change a primitive's published price for 300s (a quote change; rentals already made keep theirs). */
function setPrice(x: Primitive, amount: string) {
  const svc = x.inst.service;
  const { occupiedUntil: _o, ...cur } = svc.getResource(x.resourceId).body as any;
  svc.replaceResource({ ...cur, available: true, pricing: [{ durationSec: 300, amount }] });
}
function patchResource(x: Primitive, patch: Record<string, unknown>) {
  const svc = x.inst.service;
  const { occupiedUntil: _o, ...cur } = svc.getResource(x.resourceId).body as any;
  svc.replaceResource({ ...cur, available: true, ...patch });
}
const priceOf = async (x: Primitive) =>
  ((await (await fetch(`${x.url}/resources/${x.resourceId}`)).json()) as any).pricing.find((t: any) => t.durationSec === 300)
    .amount as string;

describe("C4-F1 — quotes before customer payment", () => {
  test("published resource carries manifestHash + quoteId/expiry; a harmless quote update (new quoteId/expiry, same price) is accepted", async () => {
    const c = await w.composite("event-production", comps());
    const q1 = await published(c);
    assert.match(q1.manifestHash, /^[0-9a-f]{64}$/);
    assert.match(q1.quoteId, /^cq-/);
    assert.ok(q1.quoteExpiresAt > w.clock.t);
    // Time passes: component quotes are re-derived with a later expiry → a new customer quoteId.
    w.clock.advance(20);
    const fresh = await reserveWith(c); // triggers a refresh (new reservation)
    assert.equal(fresh.res.status, 201, JSON.stringify(fresh.body));
    const q2 = await published(c);
    assert.notEqual(q2.quoteId, q1.quoteId, "new quote issued");
    assert.equal(q2.manifestHash, q1.manifestHash, "same material manifest");
    assert.equal(q2.pricing[0].amount, q1.pricing[0].amount, "same price");
    w.clock.advance(400); // the first reservation's hold is long gone
    // ...and the old quote is expired by now: never reused.
    const stale = await reserveWith(c, q1.quoteId);
    assert.equal(stale.res.status, 409);
    assert.equal(stale.body.error, "QUOTE_EXPIRED");
  });

  test("component price change that keeps the total (fixed-price composite) is harmless: accepted with the old quoteId, new component quote bound", async () => {
    const c = await w.composite("event-production", comps());
    const q1 = await published(c);
    const before = await priceOf(p.venue);
    setPrice(p.venue, (BigInt(before) + 1000n).toString());
    const r = await reserveWith(c, q1.quoteId);
    assert.equal(r.res.status, 201, JSON.stringify(r.body));
    const commit = c.p.store.commitment(r.body.rentalId)!;
    assert.equal(commit.price, q1.pricing[0].amount, "customer price unchanged");
    assert.equal(commit.json.authorization.customerQuoteId, q1.quoteId);
    assert.notEqual(commit.quoteId, q1.quoteId, "bound to the refreshed quote");
    const venueLink = c.p.store.get(r.body.rentalId)!.links.find((x) => x.role === "venue")!;
    assert.equal(venueLink.amount, (BigInt(before) + 1000n).toString(), "refreshed component quote committed");
    const pay = await payAndActivate(c, r);
    assert.equal(pay.amount, q1.pricing[0].amount);
    assert.equal(pay.act.res.status, 200, JSON.stringify(pay.act.body));
    assert.deepEqual(settles(), [1, 1, 1]);
  });

  test("total price changes before payment → QUOTE_CHANGED with the new quote, nothing reserved; re-authorizing with it succeeds at the new price", async () => {
    const c = await w.composite("event-production", comps(), costPlus("10000"));
    const q1 = await published(c);
    const venue = await priceOf(p.venue);
    setPrice(p.venue, (BigInt(venue) + 5000n).toString());

    const refused = await reserveWith(c, q1.quoteId);
    assert.equal(refused.res.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, "QUOTE_CHANGED");
    assert.equal(refused.body.previousPrice, q1.pricing[0].amount);
    assert.equal(refused.body.quote.price, (BigInt(q1.pricing[0].amount) + 5000n).toString());
    assert.notEqual(refused.body.quote.quoteId, q1.quoteId);
    assert.equal(customerRentals(c), 0, "no customer reservation");
    for (const k of ROLES) assert.equal(rentalsAt(p[k]), 0, `${k}: no hold`);

    const again = await reserveWith(c, refused.body.quote.quoteId);
    assert.equal(again.res.status, 201, JSON.stringify(again.body));
    const pay = await payAndActivate(c, again);
    assert.equal(pay.amount, refused.body.quote.price, "402 states the re-authorized price");
    assert.equal(pay.act.res.status, 200, JSON.stringify(pay.act.body));
    assert.deepEqual(settles(), [1, 1, 1]);
    assert.equal(c.facilitator.settleCalls.length, 1);
    assert.equal(c.p.store.commitment(again.body.rentalId)!.price, refused.body.quote.price);
  });

  test("expired customer quote → QUOTE_EXPIRED with a fresh quote; unknown quoteId → QUOTE_CHANGED; nothing reserved", async () => {
    const c = await w.composite("event-production", comps());
    const q1 = await published(c);
    w.clock.advance(c.cfg.composition.quoteTtlSec + 1);
    const r = await reserveWith(c, q1.quoteId);
    assert.equal(r.res.status, 409);
    assert.equal(r.body.error, "QUOTE_EXPIRED");
    assert.ok(r.body.quote.expiresAt > w.clock.t, "fresh quote offered");
    const u = await reserveWith(c, "cq-not-a-quote");
    assert.equal(u.res.status, 409);
    assert.equal(u.body.error, "QUOTE_CHANGED");
    assert.equal(customerRentals(c), 0);
    for (const k of ROLES) assert.equal(rentalsAt(p[k]), 0);
    const ok = await reserveWith(c, r.body.quote.quoteId);
    assert.equal(ok.res.status, 201, JSON.stringify(ok.body));
  });

  test("expired nested quote (inner composite cannot refresh) → outer refuses QUOTE_EXPIRED, nothing reserved", async () => {
    const ads = await w.primitive("ads");
    const inner = await w.composite("event-production", comps());
    const outer = await w.composite("media-campaign", {
      event: { url: inner.url, deviceUrl: inner.deviceUrl },
      ads: { url: ads.url, deviceUrl: ads.deviceUrl },
    });
    await p.av.down(); // the inner composite cannot refresh its component quotes any more
    w.clock.advance(inner.cfg.composition.quoteTtlSec + 1);
    const r = await outer.reserve();
    assert.equal(r.res.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.error, "QUOTE_EXPIRED");
    assert.equal(customerRentals(outer), 0);
    assert.equal(customerRentals(inner), 0);
    assert.equal(rentalsAt(ads), 0);
  });
});

describe("C4-F1 — material manifest changes", () => {
  for (const [name, change] of [
    ["component swap (another payee at the same URL)", (x: Primitive) => patchResource(x, { payTo: newKey().address })],
    ["resaleAllowed withdrawn", (x: Primitive) => patchResource(x, { resaleAllowed: false })],
    ["component becomes structurally different (hold window)", (x: Primitive) => patchResource(x, { holdSec: 400 })],
  ] as const) {
    test(`${name} → MANIFEST_CHANGED; earlier quote invalidated; nothing reserved`, async () => {
      const c = await w.composite("event-production", comps());
      const q1 = await published(c);
      change(p.av);
      for (const quoteId of [q1.quoteId, undefined]) {
        const r = await reserveWith(c, quoteId);
        assert.equal(r.res.status, 409, JSON.stringify(r.body));
        assert.equal(r.body.error, "MANIFEST_CHANGED");
      }
      assert.equal(customerRentals(c), 0);
      for (const k of ROLES) assert.equal(rentalsAt(p[k]), 0);
      assert.deepEqual(settles(), [0, 0, 0]);
      assert.ok(events(c, null, "catalog.manifest_changed").length + events(c, null, "catalog.quote_refresh_failed").length > 0);
    });
  }

  test("nested structure change (inner composite drops a component) → outer MANIFEST_CHANGED; nested price change alone is only a quote change", async () => {
    const ads = await w.primitive("ads");
    const inner = await w.composite("event-production", comps());
    const outer = await w.composite("media-campaign", {
      event: { url: inner.url, deviceUrl: inner.deviceUrl },
      ads: { url: ads.url, deviceUrl: ads.deviceUrl },
    });
    const q1 = await published(outer);
    // Inner price change (fixed-price outer: total unchanged) → harmless for the outer.
    await inner.restart({ resourceOverrides: { price: "150001" } });
    const ok = await outer.reserve();
    assert.equal(ok.res.status, 201, JSON.stringify(ok.body));
    assert.equal((await published(outer)).manifestHash, q1.manifestHash, "nested price is not material");
    w.clock.advance(400);
    // Structure change: the inner composite now has two components.
    await inner.restart({ resourceOverrides: { components: inner.cfg.resources[0].components.slice(0, 2) } });
    const r = await outer.reserve();
    assert.equal(r.res.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.error, "MANIFEST_CHANGED");
  });
});

describe("C4-F1 — after customer payment", () => {
  test("manifest change after payment (inner withdraws resale) → never paid, refund + release obligations, no extra customer payment", async () => {
    const ads = await w.primitive("ads");
    const inner = await w.composite("event-production", comps());
    const outer = await w.composite("media-campaign", {
      event: { url: inner.url, deviceUrl: inner.deviceUrl },
      ads: { url: ads.url, deviceUrl: ads.deviceUrl },
    });
    const r = await outer.reserve();
    assert.equal(r.res.status, 201);
    const r402 = await fetch(`${outer.url}/rentals/${r.body.rentalId}/activate`, { method: "POST", headers: r.key });
    await inner.restart({ resourceOverrides: { resaleAllowed: false } });
    const s = await signFor(r402, r.who.keyB64, w.algod.url);
    const act = await outer.activate(r.body.rentalId, r.renterKey, s.header);
    assert.notEqual(act.res.status, 200);
    assert.equal(act.body.accessToken, undefined);
    assert.equal(inner.facilitator.settleCalls.length, 0, "the changed inner composite is never paid");
    assert.deepEqual(settles(), [0, 0, 0]);
    assert.equal(outer.facilitator.settleCalls.length, 1, "customer paid once, never asked again");
    const rec = outer.p.store.get(r.body.rentalId)!.rec;
    assert.ok(["REFUND_DUE", "REFUND_PENDING"].includes(rec.state), rec.state);
    assert.ok(rec.obligations.some((o) => o.kind === "refund_customer" && o.amount === outer.cfg.resources[0].price));
    assert.ok(rec.obligations.some((o) => o.kind === "release_component"));
    assert.equal(events(outer, r.body.rentalId, "component.binding_rejected")[0].detail.reason, "MANIFEST_CHANGED");
  });

  test("component asks MORE than committed after payment → not paid, refund owed, other components released; customer never re-charged", async () => {
    const c = await w.composite("event-production", comps());
    const r = await reserveWith(c);
    assert.equal(r.res.status, 201);
    const venue = c.p.store.get(r.body.rentalId)!.links.find((x) => x.role === "venue")!;
    // A misbehaving provider raises the price of the EXISTING hold.
    p.venue.inst.db
      .prepare("UPDATE rentals SET amount = ? WHERE rental_id = ?")
      .run((BigInt(venue.amount) + 1n).toString(), venue.componentRentalId);
    const pay = await payAndActivate(c, r);
    assert.notEqual(pay.act.res.status, 200);
    assert.equal(p.venue.facilitator.settleCalls.length, 0, "never paid above the commitment");
    const refused = events(c, r.body.rentalId, "component.payment_refused").find((e) => e.detail.role === "venue")!;
    assert.equal(refused.detail.reason, "PRICE_ABOVE_COMMITMENT");
    assert.ok(!intents(c, r.body.rentalId).some((e) => e.detail.role === "venue"), "nothing signed for venue");
    const rec = c.p.store.get(r.body.rentalId)!.rec;
    assert.ok(["REFUND_DUE", "REFUND_PENDING"].includes(rec.state), rec.state);
    assert.ok(rec.obligations.some((o) => o.kind === "refund_customer" && o.amount === c.cfg.resources[0].price));
    assert.equal(c.facilitator.settleCalls.length, 1);
  });

  test("component asks LESS than committed after payment → paid the lower amount, ACTIVE, customer price unchanged", async () => {
    const c = await w.composite("event-production", comps());
    const r = await reserveWith(c);
    const venue = c.p.store.get(r.body.rentalId)!.links.find((x) => x.role === "venue")!;
    const lower = (BigInt(venue.amount) - 1000n).toString();
    p.venue.inst.db.prepare("UPDATE rentals SET amount = ? WHERE rental_id = ?").run(lower, venue.componentRentalId);
    const pay = await payAndActivate(c, r);
    assert.equal(pay.act.res.status, 200, JSON.stringify(pay.act.body));
    assert.equal(pay.amount, c.cfg.resources[0].price, "customer pays the committed price");
    const ev = events(c, r.body.rentalId, "component.price_below_commitment")[0];
    assert.deepEqual(ev.detail, { role: "venue", committed: venue.amount, paid: lower });
    assert.equal(intents(c, r.body.rentalId).find((e) => e.detail.role === "venue")!.detail.amount, lower);
    assert.deepEqual(settles(), [1, 1, 1]);
    assert.equal(c.p.store.commitment(r.body.rentalId)!.price, c.cfg.resources[0].price);
  });
});

describe("C4-F1 — the reservation journal keeps every hash", () => {
  test("commitment row + reservation.committed event carry manifestHash, component quote hashes, price, authorization; payment claim carries commitmentHash", async () => {
    const c = await w.composite("event-production", comps());
    const q = await published(c);
    const r = await reserveWith(c, q.quoteId);
    assert.equal(r.res.status, 201);
    const id = r.body.rentalId as string;
    const commit = c.p.store.commitment(id)!;
    assert.equal(commit.manifestHash, q.manifestHash);
    assert.match(commit.commitmentHash, /^[0-9a-f]{64}$/);
    assert.equal(r.body.composite.commitmentHash, commit.commitmentHash);
    const ev = events(c, id, "reservation.committed")[0].detail;
    assert.equal(ev.manifestHash, q.manifestHash);
    assert.equal(ev.price, c.cfg.resources[0].price);
    assert.equal(ev.componentQuotes.length, 3);
    for (const cq of ev.componentQuotes) assert.match(cq.quoteHash, /^[0-9a-f]{64}$/);
    assert.deepEqual(ev.authorization, { kind: "quote", customerQuoteId: q.quoteId });
    for (const l of c.p.store.get(id)!.links) {
      assert.match(l.boundMaterialHash!, /^[0-9a-f]{64}$/);
      assert.ok(ev.componentQuotes.some((x: any) => x.quoteHash === JSON.parse(l.boundQuote!).quoteHash));
    }
    const pay = await payAndActivate(c, r);
    assert.equal(pay.act.res.status, 200);
    assert.equal(events(c, id, "customer.payment_claimed")[0].detail.commitmentHash, commit.commitmentHash);
    const view = await c.view(id, r.renterKey);
    assert.equal(view.composite.manifestHash, q.manifestHash);
    assert.equal(view.composite.commitment.commitmentHash, commit.commitmentHash);
  });
});
