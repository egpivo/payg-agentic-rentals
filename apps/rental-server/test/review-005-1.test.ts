// Task 005.1: client-generated renterKey makes a reservation recoverable after a lost response.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { isValidRenterKey } from "../src/service.ts";
import { type Harness, json, makeHarness, newKey } from "./helpers.ts";

// Deterministic fixtures: fixed 32-byte keys (base64url, 43 chars).
const KEY_A = Buffer.alloc(32, 0xa1).toString("base64url");
const KEY_B = Buffer.alloc(32, 0xb2).toString("base64url");
const PAYER = newKey().address;
const ARGS = { resourceId: "dev-scope-01", durationSec: 300, payer: PAYER, idempotencyKey: "idem-1" };

const post = (h: Harness, body: object, renterKey?: string, agentRef = "agent-a") =>
  h.request("/rentals", json(body, { "X-Agent-Ref": agentRef, ...(renterKey === undefined ? {} : { "X-Renter-Key": renterKey }) }));
const tables = ["rentals", "renewals", "payment_events", "access_tokens", "releases", "app_trace"];
const dumpAll = (h: Harness) => tables.map((t) => JSON.stringify(h.db.prepare(`SELECT * FROM ${t}`).all())).join("\n");
const rentalCount = (h: Harness) => (h.db.prepare("SELECT COUNT(*) AS n FROM rentals").get() as any).n;

describe("Task 005.1 client-generated renterKey", () => {
  test("1–2. initial reservation with a client key; only its SHA-256 is stored; key not returned", async () => {
    const h = makeHarness();
    const res = await post(h, ARGS, KEY_A);
    const text = await res.text();
    assert.equal(res.status, 201);
    const body = JSON.parse(text);
    assert.ok(body.rentalId);
    assert.equal(body.renterKey, undefined);
    assert.ok(!text.includes(KEY_A));
    const row = h.db.prepare("SELECT renter_key_hash FROM rentals WHERE rental_id = ?").get(body.rentalId) as any;
    assert.equal(row.renter_key_hash, createHash("sha256").update(KEY_A).digest("hex"));
    assert.ok(!dumpAll(h).includes(KEY_A));
  });

  test("3–5, 8. response lost → identical retry recovers the same rental, no second reservation, key authenticates", async () => {
    const h = makeHarness();
    const lost = await post(h, ARGS, KEY_A); // committed server-side; the client never reads it
    assert.equal(lost.status, 201);
    const committedId = (h.db.prepare("SELECT rental_id FROM rentals").get() as any).rental_id;
    const retry = await post(h, ARGS, KEY_A);
    const r = (await retry.json()) as any;
    assert.equal(retry.status, 200);
    assert.equal(r.rentalId, committedId);
    assert.equal(r.duplicateOf, committedId);
    assert.equal(r.renterKey, undefined);
    assert.equal(rentalCount(h), 1);
    const v = await h.request(`/rentals/${committedId}`, { headers: { "X-Renter-Key": KEY_A } });
    assert.equal(v.status, 200);
    assert.equal(((await v.json()) as any).rentalId, committedId);
    // activation is reachable with the recovered credential (402 = payment requested)
    assert.equal((await h.request(`/rentals/${committedId}/activate`, { method: "POST", headers: { "X-Renter-Key": KEY_A } })).status, 402);
  });

  test("6. retry with the same idempotencyKey but a different renterKey → 409 CONFLICT, nothing created or revealed", async () => {
    const h = makeHarness();
    const first = (await (await post(h, ARGS, KEY_A)).json()) as any;
    const res = await post(h, ARGS, KEY_B);
    const text = await res.text();
    assert.equal(res.status, 409);
    assert.equal(JSON.parse(text).error, "CONFLICT");
    assert.ok(!text.includes(first.rentalId), "must not reveal the rental to a non-holder");
    assert.ok(!text.includes(KEY_A) && !text.includes(KEY_B));
    assert.equal(rentalCount(h), 1);
    assert.equal((await h.request(`/rentals/${first.rentalId}`, { headers: { "X-Renter-Key": KEY_B } })).status, 404);
  });

  test("7. retry with the same idempotencyKey and key but different arguments → 409 CONFLICT", async () => {
    const h = makeHarness();
    await post(h, ARGS, KEY_A);
    for (const changed of [{ payer: newKey().address }, { payer: newKey().address }]) {
      const res = await post(h, { ...ARGS, ...changed }, KEY_A);
      assert.equal(res.status, 409);
      assert.equal(((await res.json()) as any).error, "CONFLICT");
    }
    assert.equal(rentalCount(h), 1);
  });

  test("new idempotencyKey → new reservation subject to occupancy (409 OCCUPIED while held)", async () => {
    const h = makeHarness();
    await post(h, ARGS, KEY_A);
    const res = await post(h, { ...ARGS, idempotencyKey: "idem-2" }, KEY_B);
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as any).error, "OCCUPIED");
    h.clock.advance(90); // hold lapsed
    assert.equal((await post(h, { ...ARGS, idempotencyKey: "idem-2" }, KEY_B)).status, 201);
    assert.equal(rentalCount(h), 2);
  });

  test("a renterKey is bound to one reservation: reuse under a new idempotencyKey → 409 CONFLICT", async () => {
    const h = makeHarness();
    await post(h, ARGS, KEY_A);
    h.clock.advance(90);
    const res = await post(h, { ...ARGS, idempotencyKey: "idem-2" }, KEY_A);
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as any).error, "CONFLICT");
    assert.equal(rentalCount(h), 1);
  });

  test("the idempotency scope is agentRef: another agent with the same idempotencyKey is a new request", async () => {
    const h = makeHarness();
    await post(h, { ...ARGS, resourceId: "dev-scope-01" }, KEY_A, "agent-a");
    const res = await post(h, ARGS, KEY_B, "agent-b");
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as any).error, "OCCUPIED"); // not a duplicate; agentRef is not authentication
  });

  test("missing or malformed renterKey is rejected before anything is stored", async () => {
    const h = makeHarness();
    assert.equal((await post(h, ARGS)).status, 401);
    for (const bad of ["short", `${KEY_A}=`, `${KEY_A.slice(0, 42)}+`, "a".repeat(44), `${KEY_A.slice(0, 42)}B`]) {
      const res = await post(h, ARGS, bad);
      assert.equal(res.status, 400, bad);
      assert.equal(((await res.json()) as any).error, "INVALID_RENTER_KEY");
    }
    assert.equal(rentalCount(h), 0);
  });

  test("isValidRenterKey accepts exactly canonical 32-byte base64url", () => {
    assert.equal(isValidRenterKey(KEY_A), true);
    assert.equal(isValidRenterKey(Buffer.alloc(31).toString("base64url")), false);
    assert.equal(isValidRenterKey(Buffer.alloc(33).toString("base64url")), false);
    assert.equal(isValidRenterKey(Buffer.alloc(32).toString("base64")), false); // padded/standard alphabet
  });

  test("9. raw renterKey never appears in logs, traces, tables, error or normal responses", async () => {
    const h = makeHarness();
    const bodies: string[] = [];
    const call = async (p: Promise<Response>) => bodies.push(await (await p).text());
    await call(post(h, ARGS, KEY_A));
    const rentalId = JSON.parse(bodies[0]).rentalId;
    await call(post(h, ARGS, KEY_A)); // duplicate
    await call(post(h, ARGS, KEY_B)); // conflict
    await call(post(h, { ...ARGS, payer: "bad" }, KEY_A)); // validation error
    await call(post(h, { ...ARGS, idempotencyKey: "x" }, KEY_A)); // occupied
    await call(h.request(`/rentals/${rentalId}`, { headers: { "X-Renter-Key": KEY_A } }));
    await call(h.request(`/rentals/${rentalId}/activate`, { method: "POST", headers: { "X-Renter-Key": KEY_A } }));
    await call(h.request(`/rentals/${rentalId}/release`, { method: "POST", headers: { "X-Renter-Key": KEY_A } }));
    const everything = [bodies.join("\n"), h.log.lines.join("\n"), dumpAll(h)].join("\n");
    for (const k of [KEY_A, KEY_B]) assert.ok(!everything.includes(k), "raw renterKey leaked");
  });
});
