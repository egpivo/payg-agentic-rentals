// Stock @x402/fetch@2.34.0 client against the manual-settlement provider. No client changes.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { toClientAvmSigner } from "@x402/avm";
import { ExactAvmScheme } from "@x402/avm/exact/client";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { type Harness, makeHarness, newKey, reserve, startMockAlgod } from "./helpers.ts";

let algod: Awaited<ReturnType<typeof startMockAlgod>>;
before(async () => {
  algod = await startMockAlgod();
});
after(() => algod.close());

function stockClient(h: Harness, keyB64: string) {
  const client = new x402Client().register("algorand:*", new ExactAvmScheme(toClientAvmSigner(keyB64), { algodUrl: algod.url }));
  // Transport only: route requests to the in-process provider app.
  const transport = ((input: string | URL | Request, init?: RequestInit) => h.app.fetch(new Request(input, init))) as typeof fetch;
  return wrapFetchWithPayment(transport, client);
}

describe("x402 interoperability (stock @x402/fetch)", () => {
  test("402 → client signs → retries with standard header → 200 + valid PAYMENT-RESPONSE", async () => {
    const h = makeHarness();
    const who = newKey();
    const { body } = await reserve(h, who.address);
    const pay = stockClient(h, who.keyB64);
    const res = await pay(`http://provider.test/rentals/${body.rentalId}/activate`, {
      method: "POST",
      headers: { "X-Renter-Key": body.renterKey },
    });
    assert.equal(res.status, 200);
    const out = (await res.json()) as any;
    assert.equal(out.rental.state, "ACTIVE");
    const pr = decodePaymentResponseHeader(res.headers.get("PAYMENT-RESPONSE") as string);
    assert.equal(pr.success, true);
    assert.equal(pr.transaction, out.payment.txId);
    assert.equal(pr.network, "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe");
    assert.equal(h.facilitator.settleCalls.length, 1);
  });

  test("renewal through the stock client", async () => {
    const h = makeHarness();
    const who = newKey();
    const { body } = await reserve(h, who.address);
    const pay = stockClient(h, who.keyB64);
    const key = { "X-Renter-Key": body.renterKey };
    await pay(`http://provider.test/rentals/${body.rentalId}/activate`, { method: "POST", headers: key });
    const q = (await (
      await h.request(`/rentals/${body.rentalId}/renewals`, {
        method: "POST",
        headers: { ...key, "content-type": "application/json" },
        body: JSON.stringify({ durationSec: 300, idempotencyKey: "r1" }),
      })
    ).json()) as any;
    const res = await pay(`http://provider.test/renewals/${q.renewalId}/pay`, { method: "POST", headers: key });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as any).renewal.state, "APPLIED");
    assert.ok(decodePaymentResponseHeader(res.headers.get("PAYMENT-RESPONSE") as string).success);
  });

  test("failure semantics preserved: verify failure → final 402 with PAYMENT-REQUIRED; no settle", async () => {
    const h = makeHarness();
    h.facilitator.verifyImpl = async () => ({ isValid: false, invalidReason: "simulation_failed" });
    const who = newKey();
    const { body } = await reserve(h, who.address);
    const res = await stockClient(h, who.keyB64)(`http://provider.test/rentals/${body.rentalId}/activate`, {
      method: "POST",
      headers: { "X-Renter-Key": body.renterKey },
    });
    assert.equal(res.status, 402);
    assert.ok(res.headers.get("PAYMENT-REQUIRED"));
    assert.equal(h.facilitator.settleCalls.length, 0);
  });

  test("failure semantics preserved: payer mismatch → 409; unknown outcome → 202", async () => {
    const h = makeHarness();
    const who = newKey();
    const { body } = await reserve(h, who.address);
    const intruder = newKey();
    let res = await stockClient(h, intruder.keyB64)(`http://provider.test/rentals/${body.rentalId}/activate`, {
      method: "POST",
      headers: { "X-Renter-Key": body.renterKey },
    });
    assert.equal(res.status, 409);
    h.facilitator.settleImpl = async () => {
      throw new Error("timeout");
    };
    res = await stockClient(h, who.keyB64)(`http://provider.test/rentals/${body.rentalId}/activate`, {
      method: "POST",
      headers: { "X-Renter-Key": body.renterKey },
    });
    assert.equal(res.status, 202);
    assert.equal(h.facilitator.settleCalls.length, 1);
  });

  test("missing renterKey is rejected before any payment is requested", async () => {
    const h = makeHarness();
    const who = newKey();
    const { body } = await reserve(h, who.address);
    const res = await stockClient(h, who.keyB64)(`http://provider.test/rentals/${body.rentalId}/activate`, { method: "POST" });
    assert.equal(res.status, 401);
    assert.equal(h.facilitator.verifyCalls.length, 0);
  });
});
