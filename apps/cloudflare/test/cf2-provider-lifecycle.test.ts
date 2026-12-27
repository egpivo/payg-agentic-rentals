// Task 015 CF-2 exit criterion "single-provider lifecycle E2E in Miniflare" (design §5.2): one
// provider instance (venue-provider) of one tenant, end to end through the real CF-2 layout:
//   caller (tenantConfinedFetch) -> payg-router -> payg-provider -> ProviderDO (DO SQLite)
//                                                     └─RPC─ payg-mock-facilitator -> MockFacilitatorDO
//   caller -> payg-router -> payg-device -> DeviceDO ─RPC─ ProviderInternal (introspection)
// The renter is this test: it signs with a throwaway Ed25519 key generated per run (never funded),
// using the stock x402 client and a loopback stand-in for algod suggested params (rental-server test
// helpers). MOCK only: the mock facilitator verifies the signature for real and settles nothing.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { newKey, newRenterKey, signFor, startMockAlgod } from "../../rental-server/test/helpers.ts";
import { canonicalUrl } from "../src/identity.ts";
import { providerConfig } from "../src/topology.ts";
import { type Cf, startCf, TENANT_A } from "./fixtures/cf-harness.ts";

const ID = "venue-provider";
const P = canonicalUrl(TENANT_A, "p", ID);
const D = canonicalUrl(TENANT_A, "d", ID);
const cfg = providerConfig(ID)!;
const RESOURCE = cfg.catalog[0].resourceId;
const OP = cfg.catalog[0].operations[0];

let cf: Cf;
let algod: Awaited<ReturnType<typeof startMockAlgod>>;
before(async () => {
  cf = await startCf();
  algod = await startMockAlgod();
});
after(async () => {
  algod?.close();
  await cf?.close();
});

const send = (url: string, init: RequestInit = {}) => cf.asTenant(TENANT_A, url, init);
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  send(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const operate = (token: string) => post(`${D}/device/${RESOURCE}/operations`, { operation: OP }, { Authorization: `Bearer ${token}` });
const evidence = async () => (await (await cf.fetch(`http://harness/evidence?tenant=${TENANT_A}`)).json()) as any;

describe("Task 015 CF-2: single-provider lifecycle on Workers (Miniflare)", () => {
  const who = newKey();
  const renterKey = newRenterKey();
  const k = { "X-Renter-Key": renterKey };
  let rentalId = "";
  let token = "";
  let activationHeader = "";

  test("catalogue: the bundled venue resource is listed and available at its canonical URL", async () => {
    const r = await send(`${P}/resources`);
    assert.equal(r.status, 200);
    const list = (await r.json()) as any[];
    const room = list.find((x) => x.resourceId === RESOURCE);
    assert.ok(room, "resource listed");
    assert.equal(room.available, true);
    assert.equal(room.payTo, cfg.payTo);
  });

  test("reserve: 201 HELD with the declared payer", async () => {
    const r = await post(
      `${P}/rentals`,
      { resourceId: RESOURCE, durationSec: 300, payer: who.address, idempotencyKey: "cf2-e2e-1" },
      { ...k, "X-Agent-Ref": "cf2-agent" },
    );
    assert.equal(r.status, 201);
    const b = (await r.json()) as any;
    assert.equal(b.state, "HELD");
    rentalId = b.rentalId;
    assert.ok(rentalId);
    const again = await post(
      `${P}/rentals`,
      { resourceId: RESOURCE, durationSec: 300, payer: who.address, idempotencyKey: "cf2-e2e-2" },
      { "X-Renter-Key": newRenterKey(), "X-Agent-Ref": "cf2-agent" },
    );
    assert.equal(again.status, 409, "I1: the exclusive resource is held");
  });

  test("activate: 402 names the canonical URL; a payment from another key is refused (PAYER_MISMATCH, nothing settled)", async () => {
    const r402 = await send(`${P}/rentals/${rentalId}/activate`, { method: "POST", headers: k });
    assert.equal(r402.status, 402);
    const pr = decodePaymentRequiredHeader(r402.headers.get("PAYMENT-REQUIRED")!);
    assert.equal(pr.resource?.url, `${P}/rentals/${rentalId}/activate`);
    assert.equal(pr.accepts[0].payTo, cfg.payTo);
    const wrong = await signFor(r402, newKey().keyB64, algod.url);
    const res = await send(`${P}/rentals/${rentalId}/activate`, { method: "POST", headers: { ...k, "PAYMENT-SIGNATURE": wrong.header } });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as any).error, "PAYER_MISMATCH");
    assert.equal((await evidence()).settlements.length, 0);
  });

  test("activate: the payer's signed payment is verified and settled by the mock facilitator DO; ACTIVE with a token", async () => {
    const r402 = await send(`${P}/rentals/${rentalId}/activate`, { method: "POST", headers: k });
    const s = await signFor(r402, who.keyB64, algod.url);
    activationHeader = s.header;
    const res = await send(`${P}/rentals/${rentalId}/activate`, { method: "POST", headers: { ...k, "PAYMENT-SIGNATURE": s.header } });
    const b = (await res.json()) as any;
    assert.equal(res.status, 200, JSON.stringify(b));
    assert.equal(b.rental.state, "ACTIVE");
    assert.equal(b.payment.txId, s.txId);
    assert.ok(res.headers.get("PAYMENT-RESPONSE"));
    token = b.accessToken;
    assert.ok(token);
    const ev = await evidence();
    assert.equal(ev.mode, "mock");
    assert.equal(ev.settlements.length, 1);
    assert.equal(ev.settlements[0].txId, s.txId);
    assert.equal(ev.settlements[0].payer, who.address);
    assert.equal(ev.settlements[0].receiver, cfg.payTo);
  });

  test("activate replay: same payment returns the same result, no second settlement, no token reissued", async () => {
    const res = await send(`${P}/rentals/${rentalId}/activate`, {
      method: "POST",
      headers: { ...k, "PAYMENT-SIGNATURE": activationHeader },
    });
    const b = (await res.json()) as any;
    assert.equal(res.status, 200);
    assert.equal(b.rental.state, "ACTIVE");
    assert.equal(b.accessToken, undefined, "the token is issued once");
    assert.equal((await evidence()).settlements.length, 1);
  });

  test("view: MOCK evidence for the activation payment", async () => {
    const v = (await (await send(`${P}/rentals/${rentalId}`, { headers: k })).json()) as any;
    assert.equal(v.mode, "MOCK");
    assert.equal(v.state, "ACTIVE");
    assert.equal(v.payments.length, 1);
    assert.equal(v.payments[0].status, "confirmed");
    assert.equal(v.payments[0].evidenceSource, "mock");
    assert.equal(v.payments[0].explorerUrl, null);
    const wrongKey = await send(`${P}/rentals/${rentalId}`, { headers: { "X-Renter-Key": newRenterKey() } });
    assert.equal(wrongKey.status, 404);
  });

  test("device: status shows busy; operations introspect live over RPC and count per rental", async () => {
    const st = (await (await send(`${D}/device/${RESOURCE}/status`)).json()) as any;
    assert.equal(st.busy, true);
    const a = await operate(token);
    const ab = (await a.json()) as any;
    assert.equal(a.status, 200, JSON.stringify(ab));
    assert.equal(ab.rentalId, rentalId);
    assert.equal(ab.sequence, 1);
    assert.equal(((await (await operate(token)).json()) as any).sequence, 2);
    assert.equal((await operate("not-a-token")).status, 403);
    const noAuth = await post(`${D}/device/${RESOURCE}/operations`, { operation: OP });
    assert.equal(noAuth.status, 401);
  });

  test("renewal: quote and pay with the stored payer; APPLIED and exclusiveUntil extended", async () => {
    const before = (await (await send(`${P}/rentals/${rentalId}`, { headers: k })).json()) as any;
    const q = await post(`${P}/rentals/${rentalId}/renewals`, { durationSec: 300, idempotencyKey: "cf2-rn-1" }, k);
    assert.equal(q.status, 201);
    const quote = (await q.json()) as any;
    const r402 = await send(`${P}/renewals/${quote.renewalId}/pay`, { method: "POST", headers: k });
    assert.equal(r402.status, 402);
    const s = await signFor(r402, who.keyB64, algod.url);
    const paid = await send(`${P}/renewals/${quote.renewalId}/pay`, { method: "POST", headers: { ...k, "PAYMENT-SIGNATURE": s.header } });
    assert.equal(paid.status, 200, await paid.clone().text());
    const after = (await (await send(`${P}/rentals/${rentalId}`, { headers: k })).json()) as any;
    assert.equal(after.exclusiveUntil, before.exclusiveUntil + 300);
    assert.equal(after.payments.length, 2);
    assert.equal(after.payments[1].kind, "renewal");
    assert.equal(after.payments[1].status, "confirmed");
    const ev = await evidence();
    assert.equal(ev.settlements.length, 2);
    assert.equal(ev.settlements[1].txId, s.txId);
  });

  test("token rotation: the old token stops working at once, the new one works", async () => {
    const r = await send(`${P}/rentals/${rentalId}/access-token/rotate`, { method: "POST", headers: k });
    assert.equal(r.status, 200);
    const fresh = ((await r.json()) as any).accessToken as string;
    assert.ok(fresh && fresh !== token);
    assert.equal((await operate(token)).status, 403);
    assert.equal((await operate(fresh)).status, 200);
    token = fresh;
  });

  test("release: ENDED, device access denied, resource free again", async () => {
    const r = await send(`${P}/rentals/${rentalId}/release`, { method: "POST", headers: k });
    assert.equal(r.status, 200);
    const v = (await (await send(`${P}/rentals/${rentalId}`, { headers: k })).json()) as any;
    assert.equal(v.state, "ENDED");
    const denied = await operate(token);
    assert.equal(denied.status, 403);
    assert.equal(((await denied.json()) as any).error, "RENTAL_NOT_ACTIVE");
    const list = (await (await send(`${P}/resources`)).json()) as any[];
    assert.equal(list.find((x) => x.resourceId === RESOURCE).available, true);
  });

  test("mock facilitator audit: real verification on every payment, settle idempotent, no outbound request", async () => {
    const ev = await evidence();
    assert.equal(ev.settlements.length, 2);
    assert.ok(ev.calls.some((c: any) => c.kind === "verify" && c.ok));
    assert.deepEqual(cf.outbound, [], "nothing left workerd");
  });
});
