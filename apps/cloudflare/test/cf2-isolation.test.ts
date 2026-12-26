// Task 015 CF-2: what replaces loopback-only security on Workers (design §2.2, §2.4), in Miniflare.
// - router: only canonical payg.internal URLs of known instances; X-Payg-Tenant must equal the URL
//   tenant; /internal/* (introspection) is never served over HTTP, also when percent-encoded;
// - tenant confinement: a tenant-A caller cannot even send a tenant-B URL; tenant-B state is unchanged;
// - introspection: RPC only, per-instance HKDF secret, constant-time check kept (wrong secret 401;
//   a device holding another master cannot introspect: 503 INTROSPECTION_UNAVAILABLE);
// - network guard: every role script refuses an outbound fetch to a public URL (NETWORK_REFUSED)
//   and no request leaves workerd;
// - MOCK only: a settlement URL or a live/TestNet setting in a script's env is refused (fail closed).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { newRenterKey } from "../../rental-server/test/helpers.ts";
import { canonicalUrl, TENANT_HEADER } from "../src/identity.ts";
import { providerConfig } from "../src/topology.ts";
import { type Cf, startCf, TENANT_A, TENANT_B } from "./fixtures/cf-harness.ts";

const ID = "av-provider";
const RESOURCE = providerConfig(ID)!.catalog[0].resourceId;
const PAYER = "IFCEISKTKRJESQSVKREU6TSFLBAUIRCJKNKFESKCKVKEST2OIVMF6V5YUE"; // any valid address; never paid here
const pA = canonicalUrl(TENANT_A, "p", ID);
const pB = canonicalUrl(TENANT_B, "p", ID);

const reserveBody = (idem: string) => ({ resourceId: RESOURCE, durationSec: 300, payer: PAYER, idempotencyKey: idem });
const jsonPost = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

describe("Task 015 CF-2: router, tenant confinement and introspection", () => {
  let cf: Cf;
  before(async () => {
    cf = await startCf();
  });
  after(() => cf?.close());
  const raw = (url: string, init: RequestInit = {}) => cf.fetch(`http://harness/raw?url=${encodeURIComponent(url)}`, init);

  test("router: unknown instance, unknown device, other host, bad tenant and non-canonical paths are 404", async () => {
    const h = { [TENANT_HEADER]: TENANT_A };
    for (const url of [
      `${canonicalUrl(TENANT_A, "p", "no-such-provider")}/resources`,
      `https://payg.internal/t/${TENANT_A}/x/${ID}/resources`,
      `https://evil.example/t/${TENANT_A}/p/${ID}/resources`,
      `http://payg.internal/t/${TENANT_A}/p/${ID}/resources`,
      `https://payg.internal/t/NOT-A-TENANT/p/${ID}/resources`,
      "https://payg.internal/resources",
    ])
      assert.equal((await raw(url, { headers: h })).status, 404, url);
  });

  test("router: X-Payg-Tenant missing or different from the URL tenant is 403 and nothing is forwarded", async () => {
    assert.equal((await raw(`${pA}/resources`)).status, 403);
    assert.equal((await raw(`${pA}/resources`, { headers: { [TENANT_HEADER]: TENANT_B } })).status, 403);
    assert.equal((await raw(`${pA}/resources`, { headers: { [TENANT_HEADER]: TENANT_A } })).status, 200);
  });

  test("introspection is not reachable over HTTP, also percent-encoded or via the device URL", async () => {
    const body = { token: "x", resourceId: RESOURCE };
    for (const path of ["/internal/introspect", "/%69nternal/introspect", "/Internal/introspect", "//internal/introspect"]) {
      const r = await cf.asTenant(TENANT_A, `${pA}${path}`, jsonPost(body, { "X-Introspect-Secret": "guess" }));
      assert.equal(r.status, 404, path);
    }
    const d = await cf.asTenant(TENANT_A, `${canonicalUrl(TENANT_A, "d", ID)}/internal/introspect`, jsonPost(body));
    assert.equal(d.status, 404);
  });

  test("tenant confinement: a tenant-A caller cannot send a tenant-B URL; tenant-B state is unchanged", async () => {
    const before = (await (await cf.asTenant(TENANT_B, `${pB}/resources`)).json()) as any[];
    assert.equal(before.find((r) => r.resourceId === RESOURCE).available, true);
    const refused = await cf.asTenant(TENANT_A, `${pB}/rentals`, jsonPost(reserveBody("x-tenant-1"), { "X-Renter-Key": newRenterKey() }));
    assert.equal(refused.status, 421);
    assert.equal(refused.headers.get("x-harness-refused"), "1", "refused by the caller's wrapper, before the router");
    assert.equal(((await refused.json()) as any).error, "TENANT_CONFINEMENT");
    const after = (await (await cf.asTenant(TENANT_B, `${pB}/resources`)).json()) as any[];
    assert.equal(after.find((r) => r.resourceId === RESOURCE).available, true, "tenant B's resource is still free");
  });

  test("tenants are isolated: the same provider id holds separate state per tenant", async () => {
    const a = await cf.asTenant(TENANT_A, `${pA}/rentals`, jsonPost(reserveBody("iso-a"), { "X-Renter-Key": newRenterKey() }));
    assert.equal(a.status, 201);
    const listA = (await (await cf.asTenant(TENANT_A, `${pA}/resources`)).json()) as any[];
    assert.equal(listA.find((r) => r.resourceId === RESOURCE).available, false);
    const listB = (await (await cf.asTenant(TENANT_B, `${pB}/resources`)).json()) as any[];
    assert.equal(listB.find((r) => r.resourceId === RESOURCE).available, true);
    const b = await cf.asTenant(TENANT_B, `${pB}/rentals`, jsonPost(reserveBody("iso-b"), { "X-Renter-Key": newRenterKey() }));
    assert.equal(b.status, 201, "tenant B can hold its own copy of the exclusive resource");
  });

  test("introspection RPC: a wrong secret is refused with 401 by the unchanged constant-time check", async () => {
    const call = (secret: string) =>
      cf.fetch("http://harness/introspect", jsonPost({ tenant: TENANT_A, id: ID, secret, token: "nope", resourceId: RESOURCE }));
    const wrong = (await (await call("x".repeat(43))).json()) as any;
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error, "UNAUTHORIZED");
  });

  test("network guard: every role script refuses an outbound fetch; nothing left workerd", async () => {
    for (const worker of ["router", "provider", "device", "facilitator"]) {
      const r = (await (await cf.fetch(`http://harness/egress?worker=${worker}`)).json()) as any;
      assert.equal(r.refused, true, worker);
      assert.equal(r.code, "NETWORK_REFUSED", worker);
    }
    assert.deepEqual(cf.outbound, []);
  });
});

describe("Task 015 CF-2: a device holding another master cannot introspect", () => {
  let cf: Cf;
  before(async () => {
    cf = await startCf({ foreignDeviceMaster: true });
  });
  after(() => cf?.close());

  test("device operation fails closed with INTROSPECTION_UNAVAILABLE (provider answered 401)", async () => {
    const r = await cf.asTenant(
      TENANT_A,
      `${canonicalUrl(TENANT_A, "d", ID)}/device/${RESOURCE}/operations`,
      jsonPost({ operation: providerConfig(ID)!.catalog[0].operations[0] }, { Authorization: "Bearer some-token" }),
    );
    assert.equal(r.status, 503);
    assert.equal(((await r.json()) as any).error, "INTROSPECTION_UNAVAILABLE");
  });
});

for (const [name, env, code] of [
  ["a settlement URL", { FACILITATOR_URL: "http://127.0.0.1:8410" }, "SETTLEMENT_URL_NOT_ALLOWED"],
  ["PROVIDER_LIVE_SETTLEMENT", { PROVIDER_LIVE_SETTLEMENT: "testnet" }, "LIVE_MODE_NOT_AUTHORIZED"],
  ["PAYG_PAYMENT_MODE=live", { PAYG_PAYMENT_MODE: "live" }, "LIVE_MODE_NOT_AUTHORIZED"],
] as const) {
  describe(`Task 015 CF-2: MOCK only, provider env with ${name} is refused`, () => {
    let cf: Cf;
    before(async () => {
      cf = await startCf({ providerEnv: env });
    });
    after(() => cf?.close());

    test(`every provider request fails closed with ${code}; nothing is settled`, async () => {
      const r = await cf.asTenant(TENANT_A, `${pA}/resources`);
      assert.equal(r.status, 503);
      assert.equal(((await r.json()) as any).error, code);
      const rv = await cf.asTenant(TENANT_A, `${pA}/rentals`, jsonPost(reserveBody("refused"), { "X-Renter-Key": newRenterKey() }));
      assert.equal(rv.status, 503);
      assert.equal(((await (await cf.fetch(`http://harness/evidence?tenant=${TENANT_A}`)).json()) as any).settlements.length, 0);
      assert.deepEqual(cf.outbound, []);
    });
  });
}
