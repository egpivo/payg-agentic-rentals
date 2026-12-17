// Mandatory concurrency tests against real SQLite files (no mocked DB methods).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { activeRental, deferred, json, makeHarness, newKey, quoteRenewal, reserve, signFor, startMockAlgod } from "./helpers.ts";

let algod: Awaited<ReturnType<typeof startMockAlgod>>;
before(async () => {
  algod = await startMockAlgod();
});
after(() => algod.close());

/** A second, different signed payment for the same 402 (distinct txid). */
async function secondSignature(r402: Response, keyB64: string) {
  const s = await signFor(r402, keyB64, algod.url, (q) => ({ ...q, maxTimeoutSeconds: 61 }));
  s.payload.accepted = decodePaymentRequiredHeader(r402.headers.get("PAYMENT-REQUIRED") as string).accepts[0];
  return { ...s, header: encodePaymentSignatureHeader(s.payload) };
}

describe("concurrency", () => {
  test("1. two agents reserve the same resource simultaneously: exactly one succeeds", async () => {
    const h = makeHarness();
    const [a, b] = await Promise.all([reserve(h, newKey().address, "agent-a"), reserve(h, newKey().address, "agent-b")]);
    const statuses = [a.res.status, b.res.status].sort();
    assert.deepEqual(statuses, [201, 409]);
    assert.equal([a, b].find((x) => x.res.status === 409)!.body.error, "OCCUPIED");
  });

  test("1b. two service instances in one process sharing one SQLite file: exactly one reservation", async () => {
    const h1 = makeHarness();
    const h2 = makeHarness({ dbPath: h1.dbPath, clock: h1.clock, provider: h1.provider });
    const [a, b] = await Promise.all([reserve(h1, newKey().address, "agent-a"), reserve(h2, newKey().address, "agent-b")]);
    assert.deepEqual([a.res.status, b.res.status].sort(), [201, 409]);
    const n = h1.db.prepare("SELECT COUNT(*) AS n FROM rentals WHERE state = 'HELD'").get() as any;
    assert.equal(n.n, 1);
  });

  test("1c. the database itself rejects a second occupying rental for an exclusive resource", async () => {
    const h = makeHarness();
    await reserve(h, newKey().address);
    assert.throws(
      () =>
        h.db
          .prepare(
            `INSERT INTO rentals (rental_id, resource_id, exclusive, agent_ref, payer, duration_sec, amount, state, hold_until,
              renter_key_hash, idempotency_key, request_hash, created_at, updated_at)
             VALUES ('x','dev-scope-01',1,'z','p',300,'50000','HELD',1,'h','k','r',1,1)`,
          )
          .run(),
      /UNIQUE/,
    );
  });

  test("2. the same payment submitted twice concurrently: exactly one settle call", async () => {
    const h = makeHarness();
    const gate = deferred<void>();
    h.facilitator.settleImpl = async (_p, txId) => {
      await gate.promise;
      return { success: true, transaction: txId, network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe" };
    };
    const who = newKey();
    const { body } = await reserve(h, who.address);
    const key = { "X-Renter-Key": body.renterKey };
    const r402 = await h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: key });
    const s = await signFor(r402, who.keyB64, algod.url);
    const send = () =>
      h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: { ...key, "PAYMENT-SIGNATURE": s.header } });
    const p1 = send();
    const p2 = send();
    await new Promise((r) => setTimeout(r, 30));
    gate.resolve();
    const [a, b] = await Promise.all([p1, p2]);
    assert.deepEqual([a.status, b.status].sort(), [200, 202]);
    assert.deepEqual(h.facilitator.settleCalls, [s.txId]);
    assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM payment_events").get() as any).n, 1);
  });

  test("3. two different payment transactions compete for one rental: only one is settled", async () => {
    const h = makeHarness();
    const gate = deferred<void>();
    h.facilitator.settleImpl = async (_p, txId) => {
      await gate.promise;
      return { success: true, transaction: txId, network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe" };
    };
    const who = newKey();
    const { body } = await reserve(h, who.address);
    const key = { "X-Renter-Key": body.renterKey };
    const r402 = await h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: key });
    const s1 = await signFor(r402, who.keyB64, algod.url);
    const s2 = await secondSignature(r402, who.keyB64);
    assert.notEqual(s1.txId, s2.txId);
    const send = (hdr: string) =>
      h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: { ...key, "PAYMENT-SIGNATURE": hdr } });
    const p1 = send(s1.header);
    const p2 = send(s2.header);
    await new Promise((r) => setTimeout(r, 30));
    gate.resolve();
    const [a, b] = await Promise.all([p1, p2]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(h.facilitator.settleCalls.length, 1);
    const live = h.db.prepare("SELECT COUNT(*) AS n FROM payment_events WHERE status IN ('settling','unknown','confirmed')").get() as any;
    assert.equal(live.n, 1);
  });

  test("4. concurrent renewal payments cannot apply the same renewal twice", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const gate = deferred<void>();
    h.facilitator.settleImpl = async (_p, txId) => {
      await gate.promise;
      return { success: true, transaction: txId, network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe" };
    };
    const { quote, r402 } = await quoteRenewal(h, r.rentalId, r.key);
    const s1 = await signFor(r402, r.who.keyB64, algod.url);
    const s2 = await secondSignature(r402, r.who.keyB64);
    const pay = (hdr: string) =>
      h.request(`/renewals/${quote.renewalId}/pay`, { method: "POST", headers: { ...r.key, "PAYMENT-SIGNATURE": hdr } });
    const ps = [pay(s1.header), pay(s1.header), pay(s2.header)];
    await new Promise((res) => setTimeout(res, 30));
    gate.resolve();
    const out = await Promise.all(ps);
    assert.deepEqual(out.map((x) => x.status).sort(), [200, 202, 409]);
    assert.equal(h.facilitator.settleCalls.length, 2); // activation + one renewal
    const view = (await (await h.request(`/rentals/${r.rentalId}`, { headers: r.key })).json()) as any;
    assert.equal(view.exclusiveUntil, r.body.rental.exclusiveUntil + 300); // extended exactly once
  });

  test("4b. concurrent quotes with one idempotency key yield one renewal", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    const q = () => h.request(`/rentals/${r.rentalId}/renewals`, json({ durationSec: 300, idempotencyKey: "same" }, r.key));
    const [a, b] = await Promise.all([q(), q()]);
    assert.deepEqual([a.status, b.status].sort(), [200, 201]);
    assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM renewals").get() as any).n, 1);
  });

  test("5. concurrent release requests return the same ENDED result", async () => {
    const h = makeHarness();
    const r = await activeRental(h, algod.url);
    h.clock.advance(20);
    const rel = () => h.request(`/rentals/${r.rentalId}/release`, { method: "POST", headers: r.key });
    const res = await Promise.all([rel(), rel(), rel()]);
    const bodies = (await Promise.all(res.map((x) => x.json()))) as any[];
    assert.deepEqual(
      res.map((x) => x.status),
      [200, 200, 200],
    );
    const strip = ({ duplicateOf: _d, ...rest }: any) => rest;
    assert.deepEqual(strip(bodies[1]), strip(bodies[0]));
    assert.deepEqual(strip(bodies[2]), strip(bodies[0]));
    assert.equal(bodies[0].state, "ENDED");
    assert.equal(bodies[0].unusedSec, 280);
    assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM releases").get() as any).n, 1);
  });

  test("6. a server restart during settlement does not cause another settlement call", async () => {
    const h1 = makeHarness();
    h1.facilitator.settleImpl = () => new Promise(() => {}); // hangs: process killed mid-settle
    const who = newKey();
    const { body } = await reserve(h1, who.address);
    const key = { "X-Renter-Key": body.renterKey };
    const r402 = await h1.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: key });
    const s = await signFor(r402, who.keyB64, algod.url);
    void h1.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: { ...key, "PAYMENT-SIGNATURE": s.header } });
    await new Promise((r) => setTimeout(r, 30));

    const h2 = makeHarness({ dbPath: h1.dbPath, clock: h1.clock, provider: h1.provider });
    // client retries with the same payment and with a new one: neither settles
    const retry = await h2.request(`/rentals/${body.rentalId}/activate`, {
      method: "POST",
      headers: { ...key, "PAYMENT-SIGNATURE": s.header },
    });
    assert.equal(retry.status, 202);
    const s2 = await secondSignature(r402, who.keyB64);
    const other = await h2.request(`/rentals/${body.rentalId}/activate`, {
      method: "POST",
      headers: { ...key, "PAYMENT-SIGNATURE": s2.header },
    });
    assert.equal(other.status, 409);
    // reconciler (chain still unknown) leaves it unresolved and never settles
    h1.clock.advance(31);
    h2.chain.fallback = { status: "error", reason: "indexer unavailable" };
    const rep = await h2.reconciler.runOnce();
    assert.deepEqual(rep.stillUnknown, [s.txId]);
    assert.equal(h2.facilitator.settleCalls.length, 0);
    assert.equal(h1.facilitator.settleCalls.length, 1);
    const v = (await (await h2.request(`/rentals/${body.rentalId}`, { headers: key })).json()) as any;
    assert.equal(v.state, "UNKNOWN");
  });
});
