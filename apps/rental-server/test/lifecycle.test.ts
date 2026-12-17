import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { activeRental, INTROSPECT_SECRET, json, makeHarness, newKey, reserve, startMockAlgod } from "./helpers.ts";

let algod: Awaited<ReturnType<typeof startMockAlgod>>;
before(async () => {
  algod = await startMockAlgod();
});
after(() => algod.close());

describe("catalogue and reservation", () => {
  test("catalogue shows availability without revealing the renter", async () => {
    const h = makeHarness();
    let list = (await (await h.request("/resources")).json()) as any[];
    assert.equal(list[0].available, true);
    const who = newKey();
    await reserve(h, who.address);
    list = (await (await h.request("/resources")).json()) as any[];
    assert.equal(list[0].available, false);
    assert.equal(list[0].occupiedUntil, h.clock.t + 90);
    assert.ok(!JSON.stringify(list).includes(who.address));
    assert.equal((await h.request("/resources/nope")).status, 404);
  });

  test("validation: zero/unknown duration 422, bad payer 422, unknown resource 404", async () => {
    const h = makeHarness();
    const payer = newKey().address;
    const post = (b: object) =>
      h.request("/rentals", json({ resourceId: "dev-scope-01", payer, idempotencyKey: `i${Math.random()}`, ...b }));
    assert.equal((await post({ durationSec: 0 })).status, 422);
    assert.equal((await post({ durationSec: 301 })).status, 422);
    assert.equal((await post({ durationSec: 300, payer: "not-an-address" })).status, 422);
    assert.equal((await post({ durationSec: 300, resourceId: "nope" })).status, 404);
  });

  test("idempotent reserve: same key → same rental, renterKey not repeated; different args → 409", async () => {
    const h = makeHarness();
    const payer = newKey().address;
    const b = { resourceId: "dev-scope-01", durationSec: 300, payer, idempotencyKey: "same" };
    const r1 = (await (await h.request("/rentals", json(b))).json()) as any;
    const res2 = await h.request("/rentals", json(b));
    const r2 = (await res2.json()) as any;
    assert.equal(res2.status, 200);
    assert.equal(r2.duplicateOf, r1.rentalId);
    assert.equal(r2.renterKey, undefined);
    const res3 = await h.request("/rentals", json({ ...b, payer: newKey().address }));
    assert.equal(res3.status, 409);
    assert.equal(((await res3.json()) as any).error, "CONFLICT");
  });

  test("the current renter cannot reserve again (must renew)", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const again = await reserve(h, r.who.address);
    assert.equal(again.res.status, 409);
    assert.equal(again.body.error, "OCCUPIED");
  });

  test("a lapsed hold frees the resource", async () => {
    const h = makeHarness();
    await reserve(h, newKey().address);
    h.clock.advance(90);
    assert.equal((await reserve(h, newKey().address, "agent-b")).res.status, 201);
  });
});

describe("renterKey authentication", () => {
  test("get_rental: missing key 401; wrong key and unknown id give identical 404", async () => {
    const h = makeHarness();
    const { body } = await reserve(h, newKey().address);
    assert.equal((await h.request(`/rentals/${body.rentalId}`)).status, 401);
    const wrong = await h.request(`/rentals/${body.rentalId}`, { headers: { "X-Renter-Key": "rk_wrong" } });
    const unknown = await h.request("/rentals/rnt_00000000-0000-0000-0000-000000000000", { headers: { "X-Renter-Key": "rk_wrong" } });
    assert.equal(wrong.status, 404);
    assert.equal(unknown.status, 404);
    assert.deepEqual(await wrong.json(), await unknown.json());
    const ok = await h.request(`/rentals/${body.rentalId}`, { headers: { "X-Renter-Key": body.renterKey } });
    assert.equal(ok.status, 200);
  });

  test("activate, renew and release all require the renterKey", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const bad = { "X-Renter-Key": "rk_nope" };
    assert.equal((await h.request(`/rentals/${r.rentalId}/activate`, { method: "POST", headers: bad })).status, 404);
    assert.equal((await h.request(`/rentals/${r.rentalId}/renewals`, json({ durationSec: 300, idempotencyKey: "x" }, bad))).status, 404);
    assert.equal((await h.request(`/rentals/${r.rentalId}/release`, { method: "POST", headers: bad })).status, 404);
    const q = (await (
      await h.request(`/rentals/${r.rentalId}/renewals`, json({ durationSec: 300, idempotencyKey: "x" }, r.key))
    ).json()) as any;
    assert.equal((await h.request(`/renewals/${q.renewalId}/pay`, { method: "POST", headers: bad })).status, 404);
    assert.equal((await h.request(`/renewals/${q.renewalId}/pay`, { method: "POST" })).status, 401);
  });
});

describe("release and introspection", () => {
  const introspect = (h: ReturnType<typeof makeHarness>, token: string, resourceId = "dev-scope-01", secret = INTROSPECT_SECRET) =>
    h.request("/internal/introspect", json({ token, resourceId }, { "X-Introspect-Secret": secret }));

  test("introspection requires the shared secret", async () => {
    const h = makeHarness();
    assert.equal((await introspect(h, "x", "dev-scope-01", "wrong")).status, 401);
  });

  test("token valid while ACTIVE; release revokes immediately; repeat release returns stored result", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    let i = (await (await introspect(h, r.accessToken)).json()) as any;
    assert.equal(i.active, true);
    assert.equal(i.rentalId, r.rentalId);
    assert.equal(((await (await introspect(h, r.accessToken, "dev-scope-99")).json()) as any).reason, "wrong_resource");
    h.clock.advance(10);
    const rel1 = (await (await h.request(`/rentals/${r.rentalId}/release`, { method: "POST", headers: r.key })).json()) as any;
    assert.deepEqual(rel1.refund, { amount: "0", policy: "none" });
    assert.equal(rel1.unusedSec, 290);
    i = (await (await introspect(h, r.accessToken)).json()) as any;
    assert.equal(i.active, false);
    h.clock.advance(5);
    const rel2 = (await (await h.request(`/rentals/${r.rentalId}/release`, { method: "POST", headers: r.key })).json()) as any;
    assert.equal(rel2.endedAt, rel1.endedAt);
    assert.equal(rel2.duplicateOf, r.rentalId);
    assert.equal((await reserve(h, newKey().address, "agent-b")).res.status, 201); // free immediately
  });

  test("expiry invalidates the token (strict <) and frees the resource", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    h.clock.advance(299);
    assert.equal(((await (await introspect(h, r.accessToken)).json()) as any).active, true);
    h.clock.advance(1);
    assert.equal(((await (await introspect(h, r.accessToken)).json()) as any).active, false);
    const v = (await (await h.request(`/rentals/${r.rentalId}`, { headers: r.key })).json()) as any;
    assert.equal(v.state, "ENDED");
    assert.equal(v.endReason, "expired");
  });

  test("release of a rental that never became ACTIVE → 409 NOT_ACTIVE", async () => {
    const h = makeHarness();
    const { body } = await reserve(h, newKey().address);
    const res = await h.request(`/rentals/${body.rentalId}/release`, { method: "POST", headers: { "X-Renter-Key": body.renterKey } });
    assert.equal(res.status, 409);
  });
});

describe("secrets never stored or logged in plaintext", () => {
  test("renterKey and accessToken are absent from logs, traces and every table", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    await h.request(`/rentals/${r.rentalId}`, { headers: r.key });
    await h.request(
      "/internal/introspect",
      json({ token: r.accessToken, resourceId: "dev-scope-01" }, { "X-Introspect-Secret": INTROSPECT_SECRET }),
    );
    await h.request(`/rentals/${r.rentalId}/release`, { method: "POST", headers: r.key });
    const logs = h.log.lines.join("\n");
    for (const secret of [r.renterKey, r.accessToken, INTROSPECT_SECRET]) {
      assert.ok(!logs.includes(secret), "secret leaked into logs");
      for (const t of ["rentals", "renewals", "payment_events", "access_tokens", "releases", "app_trace"]) {
        const dump = JSON.stringify(h.db.prepare(`SELECT * FROM ${t}`).all());
        assert.ok(!dump.includes(secret), `secret stored in plaintext in ${t}`);
      }
    }
  });

  test("application trace is separate from payment evidence", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const events = (h.db.prepare("SELECT event FROM app_trace WHERE rental_id = ? ORDER BY id").all(r.rentalId) as any[]).map(
      (e) => e.event,
    );
    assert.deepEqual(events, ["rental.held", "payment.claimed", "payment.settle_start", "rental.active", "token.issued"]);
    const v = (await (await h.request(`/rentals/${r.rentalId}`, { headers: r.key })).json()) as any;
    assert.ok(!("trace" in v));
    assert.deepEqual(Object.keys(v.payments[0]).sort(), [
      "amount",
      "asaId",
      "chainVerifiedAt",
      "confirmedRound",
      "evidenceSource",
      "explorerUrl",
      "facilitatorSettledAt",
      "kind",
      "network",
      "payTo",
      "payer",
      "settledAt",
      "status",
      "txId",
    ]);
  });

  test("evidence backfill (legacy unverified confirmed rows): full identity incl. txid", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    h.db.prepare("UPDATE payment_events SET chain_verified_at = NULL, confirmed_round = NULL").run(); // pre-004.1 row
    const good = h.chain.results.get(r.txId)!;
    // txid mismatch: never marked verified
    h.chain.results.set(r.txId, { status: "found", tx: { ...(good as any).tx, txId: "OTHERTX" } });
    let rep = await h.reconciler.runOnce();
    assert.deepEqual(rep.mismatched, [r.txId]);
    assert.equal((h.db.prepare("SELECT chain_verified_at FROM payment_events").get() as any).chain_verified_at, null);
    // incomplete evidence (lookup error): nothing changes
    h.chain.results.set(r.txId, { status: "error", reason: "indexer down" });
    rep = await h.reconciler.runOnce();
    assert.deepEqual(rep.verified, []);
    assert.equal((h.db.prepare("SELECT status FROM payment_events").get() as any).status, "confirmed");
    // correct evidence: verified, outcome unchanged
    h.chain.results.set(r.txId, good);
    rep = await h.reconciler.runOnce();
    assert.deepEqual(rep.verified, [r.txId]);
    const v = (await (await h.request(`/rentals/${r.rentalId}`, { headers: r.key })).json()) as any;
    assert.ok(v.payments[0].chainVerifiedAt);
    assert.equal(v.state, "ACTIVE");
  });
});
