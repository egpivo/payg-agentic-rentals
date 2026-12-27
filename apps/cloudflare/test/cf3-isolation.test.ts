// Task 015 CF-3: the composite role script keeps every CF-2 guarantee (design §2.2, §2.4, §3.6
// condition 1 as it applies to non-MCP scripts):
// - payg-composite has no route of its own: only the router reaches it, at /t/<tenant>/p/<id>; the
//   router refuses unknown ids, /d/ for a composite (its access gateway is on /p/), a missing or
//   wrong X-Payg-Tenant, and /internal/* (also percent-encoded);
// - outbound fetch is refused inside payg-composite (egress probe);
// - MOCK only: a settlement URL or a live/TestNet setting in its env is refused before anything is
//   served; a missing or short COMPOSITE_SEAL_SECRET is refused (no fallback key).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { type Cf3, P, startCf3, TENANT_A, TENANT_B } from "./fixtures/cf3-harness.ts";

const A = (t: string) => P(t, "media-campaign");

describe("Task 015 CF-3: router and payg-composite isolation", () => {
  let cf: Cf3;
  before(async () => {
    cf = await startCf3();
  });
  after(async () => cf?.close());

  const raw = (url: string, headers: Record<string, string> = {}) =>
    cf.fetch(`http://harness/raw?url=${encodeURIComponent(url)}`, { headers });

  test("the router forwards /p/<composite> only with the matching tenant header; /d/<composite> and unknown ids are 404", async () => {
    assert.equal((await raw(`${A(TENANT_A)}/resources`, { "X-Payg-Tenant": TENANT_A })).status, 200);
    assert.equal((await raw(`${A(TENANT_A)}/resources`)).status, 403);
    assert.equal((await raw(`${A(TENANT_A)}/resources`, { "X-Payg-Tenant": TENANT_B })).status, 403);
    assert.equal(
      (await raw(`https://payg.internal/t/${TENANT_A}/d/media-campaign/device/campaign-01/status`, { "X-Payg-Tenant": TENANT_A })).status,
      404,
    );
    assert.equal(
      (await raw(`https://payg.internal/t/${TENANT_A}/p/no-such-composite/resources`, { "X-Payg-Tenant": TENANT_A })).status,
      404,
    );
  });

  test("/internal/* of a composite is never served over HTTP (also percent-encoded)", async () => {
    for (const path of ["/internal/introspect", "/%69nternal/introspect", "//internal/introspect"]) {
      const r = await cf.asTenant(TENANT_A, `${A(TENANT_A)}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "x", resourceId: "campaign-01" }),
      });
      assert.equal(r.status, 404, path);
    }
  });

  test("payg-composite refuses outbound fetch (egress probe)", async () => {
    const r = (await (await cf.fetch("http://harness/egress?worker=composite")).json()) as any;
    assert.equal(r.refused, true);
    assert.equal(r.code, "NETWORK_REFUSED");
    assert.deepEqual(cf.outbound, []);
  });
});

describe("Task 015 CF-3: payg-composite is MOCK only and needs its Worker secret", () => {
  for (const [env, code] of [
    [{ FACILITATOR_URL: "http://127.0.0.1:8401" }, "SETTLEMENT_URL_NOT_ALLOWED"],
    [{ ALGOD_URL: "https://testnet-api.example" }, "SETTLEMENT_URL_NOT_ALLOWED"],
    [{ PAYG_PAYMENT_MODE: "live" }, "LIVE_MODE_NOT_AUTHORIZED"],
    [{ PROVIDER_LIVE_SETTLEMENT: "1" }, "LIVE_MODE_NOT_AUTHORIZED"],
  ] as const) {
    test(`${Object.keys(env)[0]} in the composite env -> ${code}, nothing served`, async () => {
      const cf = await startCf3({ compositeEnv: env as Record<string, string> });
      try {
        const r = await cf.asTenant(TENANT_A, `${A(TENANT_A)}/resources`);
        assert.equal(r.status, 503);
        assert.equal(((await r.json()) as any).error, code);
        const d = await cf.dump("composite", TENANT_A, "media-campaign");
        assert.equal((d.mock_payer ?? []).length, 0, "no MOCK payer key generated");
        assert.equal((d.payg_do_instance ?? []).length, 0, "the instance was never opened");
      } finally {
        await cf.close();
      }
    });
  }

  for (const [label, secret] of [
    ["missing", null],
    ["short", "too-short"],
  ] as const) {
    test(`${label} COMPOSITE_SEAL_SECRET -> refused (no fallback key, no payer key)`, async () => {
      const cf = await startCf3({ compositeSealSecret: secret });
      try {
        const r = await cf.asTenant(TENANT_A, `${A(TENANT_A)}/resources`);
        assert.equal(r.status, 503);
        assert.equal(((await r.json()) as any).error, "WORKER_SECRET_MISSING");
        assert.equal(((await cf.dump("composite", TENANT_A, "media-campaign")).mock_payer ?? []).length, 0);
      } finally {
        await cf.close();
      }
    });
  }
});
