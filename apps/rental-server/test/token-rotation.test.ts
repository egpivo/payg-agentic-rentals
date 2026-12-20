// A3-P1-1: access-token rotation (recovery after a lost activation response).
// Real SQLite, mock facilitator/chain, loopback-free (app.request). No sleeps.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  activeRental,
  deferred,
  INTROSPECT_SECRET,
  makeHarness,
  newKey,
  newRenterKey,
  reserve,
  signFor,
  startMockAlgod,
} from "./helpers.ts";

let algod: Awaited<ReturnType<typeof startMockAlgod>>;
before(async () => {
  algod = await startMockAlgod();
});
after(() => algod.close());

type H = ReturnType<typeof makeHarness>;
const rotate = (h: H, rentalId: string, renterKey?: string) =>
  h.request(`/rentals/${rentalId}/access-token/rotate`, { method: "POST", headers: renterKey ? { "X-Renter-Key": renterKey } : {} });
const introspect = async (h: H, token: string) =>
  (await (
    await h.request("/internal/introspect", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Introspect-Secret": INTROSPECT_SECRET },
      body: JSON.stringify({ token, resourceId: "dev-scope-01" }),
    })
  ).json()) as any;
const validTokens = (h: H, rentalId: string) =>
  (h.db.prepare("SELECT COUNT(*) AS n FROM access_tokens WHERE rental_id = ? AND revoked_at IS NULL").get(rentalId) as any).n;

describe("POST /rentals/:id/access-token/rotate", () => {
  test("original renter gets a new token; the old one is invalid; no payment/settle happens", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const settles = h.facilitator.settleCalls.length;
    const res = await rotate(h, r.rentalId, r.renterKey);
    assert.equal(res.status, 200);
    const b = (await res.json()) as any;
    assert.equal(b.state, "ACTIVE");
    assert.match(b.accessToken, /^at_/);
    assert.notEqual(b.accessToken, r.accessToken);
    assert.equal((await introspect(h, r.accessToken)).active, false);
    assert.equal((await introspect(h, b.accessToken)).active, true);
    assert.equal(validTokens(h, r.rentalId), 1);
    assert.equal(h.facilitator.settleCalls.length, settles);
    // token material never in logs or trace
    const trace = JSON.stringify(h.db.prepare("SELECT * FROM app_trace").all());
    for (const t of [r.accessToken, b.accessToken]) {
      assert.ok(!h.log.lines.join("\n").includes(t));
      assert.ok(!trace.includes(t));
    }
    assert.ok(trace.includes("token.rotated"));
  });

  test("a different renter gets 404 (no oracle), missing key 401; token unchanged", async () => {
    const h = makeHarness();
    // renter B holds a real renterKey for an earlier (lapsed) rental of the same resource
    const b = await reserve(h, newKey().address, "agent-b");
    h.clock.advance(90);
    const r = await activeRental(h, algod.url);
    assert.equal((await rotate(h, r.rentalId, b.body.renterKey)).status, 404);
    assert.equal((await rotate(h, r.rentalId, newRenterKey())).status, 404);
    assert.equal((await rotate(h, r.rentalId)).status, 401);
    assert.equal((await introspect(h, r.accessToken)).active, true);
  });

  test("unconfirmed payment (HELD, SETTLING) is refused", async () => {
    const h = makeHarness();
    const who = newKey();
    const { body } = await reserve(h, who.address);
    const k = { "X-Renter-Key": body.renterKey as string };
    const held = await rotate(h, body.rentalId, body.renterKey);
    assert.equal(held.status, 409);
    assert.equal(((await held.json()) as any).error, "NOT_ACTIVE");
    const gate = deferred<void>();
    const inner = h.facilitator.settleImpl;
    h.facilitator.settleImpl = async (p, tx) => {
      await gate.promise;
      return inner(p, tx);
    };
    const r402 = await h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: k });
    const s = await signFor(r402, who.keyB64, algod.url);
    const paying = h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: { ...k, "PAYMENT-SIGNATURE": s.header } });
    // wait (deterministically) until the settle call is in flight
    while (h.facilitator.settleCalls.length === 0) await new Promise((r) => setImmediate(r));
    const mid = await rotate(h, body.rentalId, body.renterKey);
    assert.equal(mid.status, 409);
    assert.equal(((await mid.json()) as any).error, "PAYMENT_IN_PROGRESS");
    const rel = await h.request(`/rentals/${body.rentalId}/release`, { method: "POST", headers: k });
    assert.equal(rel.status, 409);
    assert.equal(((await rel.json()) as any).error, "PAYMENT_IN_PROGRESS");
    gate.resolve();
    assert.equal((await paying).status, 200);
    assert.equal((await rotate(h, body.rentalId, body.renterKey)).status, 200);
  });

  test("released or expired rental is refused", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    assert.equal((await h.request(`/rentals/${r.rentalId}/release`, { method: "POST", headers: r.key })).status, 200);
    const a = await rotate(h, r.rentalId, r.renterKey);
    assert.equal(a.status, 409);
    assert.equal(((await a.json()) as any).error, "RENTAL_ENDED");
    assert.equal(validTokens(h, r.rentalId), 0);

    const h2 = makeHarness();
    const r2 = await activeRental(h2, algod.url);
    h2.clock.advance(301);
    const b = await rotate(h2, r2.rentalId, r2.renterKey);
    assert.equal(b.status, 409);
    assert.equal(((await b.json()) as any).error, "RENTAL_ENDED");
    assert.equal(validTokens(h2, r2.rentalId), 0);
  });

  test("concurrent rotations leave exactly one valid token (the last one returned)", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const res = await Promise.all(Array.from({ length: 8 }, () => rotate(h, r.rentalId, r.renterKey)));
    const toks = await Promise.all(res.map(async (x) => ((await x.json()) as any).accessToken as string));
    assert.ok(res.every((x) => x.status === 200));
    assert.equal(new Set(toks).size, 8);
    assert.equal(validTokens(h, r.rentalId), 1);
    const active = [];
    for (const t of [r.accessToken, ...toks]) if ((await introspect(h, t)).active) active.push(t);
    assert.equal(active.length, 1);
  });

  test("lost rotation response: calling again yields a working token, earlier ones are dead", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const lost = ((await (await rotate(h, r.rentalId, r.renterKey)).json()) as any).accessToken; // "lost"
    const again = ((await (await rotate(h, r.rentalId, r.renterKey)).json()) as any).accessToken;
    assert.equal((await introspect(h, lost)).active, false);
    assert.equal((await introspect(h, again)).active, true);
  });

  test("provider restart (reopen same DB) keeps rotation semantics", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const t1 = ((await (await rotate(h, r.rentalId, r.renterKey)).json()) as any).accessToken;
    h.db.close();
    const h2 = makeHarness({ dbPath: h.dbPath, clock: h.clock, provider: h.provider });
    assert.equal((await introspect(h2, t1)).active, true);
    assert.equal((await introspect(h2, r.accessToken)).active, false);
    const t2 = ((await (await rotate(h2, r.rentalId, r.renterKey)).json()) as any).accessToken;
    assert.equal((await introspect(h2, t1)).active, false);
    assert.equal((await introspect(h2, t2)).active, true);
    assert.equal(validTokens(h2, r.rentalId), 1);
    // the activation is still a single payment; a repeat activate does not re-issue or re-settle
    const again = await h2.request(`/rentals/${r.rentalId}/activate`, { method: "POST", headers: r.key });
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as any).accessToken, undefined);
    assert.equal(h2.facilitator.settleCalls.length, 0);
  });
});
