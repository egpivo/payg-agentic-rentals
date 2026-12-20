// Task 007.3: POST /rentals/:id/cancel — an unpaid HELD reservation can be released early.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { activeRental, makeHarness, newKey, reserve, startMockAlgod } from "./helpers.ts";

let algod: Awaited<ReturnType<typeof startMockAlgod>>;
before(async () => {
  algod = await startMockAlgod();
});
after(() => algod.close());

test("cancel: HELD → EXPIRED (cancelled), idempotent, frees the resource, then no payment is accepted", async () => {
  const h = makeHarness();
  const { body } = await reserve(h, newKey().address);
  const k = { "X-Renter-Key": body.renterKey };
  const c1 = await h.request(`/rentals/${body.rentalId}/cancel`, { method: "POST", headers: k });
  assert.equal(c1.status, 200);
  const b1 = (await c1.json()) as any;
  assert.deepEqual([b1.state, b1.endReason], ["EXPIRED", "cancelled"]);
  const c2 = (await (await h.request(`/rentals/${body.rentalId}/cancel`, { method: "POST", headers: k })).json()) as any;
  assert.equal(c2.duplicateOf, body.rentalId);
  assert.equal(c2.endedAt, b1.endedAt);
  const r402 = await h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: k });
  assert.equal(r402.status, 410, "no payment challenge for a cancelled hold");
  const again = await reserve(h, newKey().address);
  assert.equal(again.res.status, 201, "resource free again");
});

test("cancel: requires the renterKey; a paid (ACTIVE) rental cannot be cancelled", async () => {
  const h = makeHarness();
  const a = await activeRental(h, algod.url);
  assert.equal((await h.request(`/rentals/${a.rentalId}/cancel`, { method: "POST" })).status, 401);
  const c = await h.request(`/rentals/${a.rentalId}/cancel`, { method: "POST", headers: a.key });
  assert.equal(c.status, 409);
  assert.equal(((await c.json()) as any).error, "NOT_CANCELLABLE");
});
