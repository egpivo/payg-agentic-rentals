// Task 015 CF-2 unit tests (Node): identity and URL scheme (design §2.4), tenant-confined fetch,
// per-instance introspection secrets (§2.2), the internal-path rule, the Workers fetch guard and the
// MOCK-only configuration check (§2.2, §3.6 condition 1). These modules are runtime-neutral; the
// same code runs in workerd in the Miniflare tests.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertMockOnlyEnv, installFetchGuard, WorkersConfigError } from "../src/fetch-guard.ts";
import {
  canonicalUrl,
  doName,
  isTenant,
  parseCanonical,
  TENANT_HEADER,
  TenantConfinementError,
  tenantConfinedFetch,
  tenantOf,
} from "../src/identity.ts";
import { isInternalPath } from "../src/paths.ts";
import { introspectSecretFor, WorkerSecretError } from "../src/secrets.ts";
import { hasDevice, PROVIDERS } from "../src/topology.ts";

const A = tenantOf("https://idp.example/", "alice");
const B = tenantOf("https://idp.example/", "bob");

describe("Task 015 CF-2: identity and URL scheme", () => {
  test("tenantOf: 26 lowercase base32 chars, deterministic, distinct per (iss, sub), no iss/sub ambiguity", () => {
    assert.ok(isTenant(A));
    assert.equal(A, tenantOf("https://idp.example/", "alice"));
    assert.notEqual(A, B);
    assert.throws(() => tenantOf("a\nb", "c"), /newline/, "iss with a newline would collide with (a, b\\nc)");
    assert.notEqual(tenantOf("https://other-idp.example/", "alice"), A);
    assert.throws(() => tenantOf("", "alice"));
  });

  test("canonical URLs and DO names", () => {
    assert.equal(canonicalUrl(A, "p", "venue-provider"), `https://payg.internal/t/${A}/p/venue-provider`);
    assert.equal(canonicalUrl(A, "d", "venue-provider"), `https://payg.internal/t/${A}/d/venue-provider`);
    assert.equal(doName(A, "venue-provider"), `${A}/venue-provider`);
    assert.throws(() => canonicalUrl("BAD", "p", "venue-provider"));
    assert.throws(() => canonicalUrl(A, "p", "../x"));
  });

  test("parseCanonical accepts only https://payg.internal/t/<tenant>/{p|d}/<id>[/...]", () => {
    assert.deepEqual(parseCanonical(`https://payg.internal/t/${A}/p/av-provider/rentals/r1`), {
      tenant: A,
      role: "p",
      id: "av-provider",
      prefix: `/t/${A}/p/av-provider`,
      rest: "/rentals/r1",
    });
    assert.equal(parseCanonical(`https://payg.internal/t/${A}/d/av-provider`)?.rest, "");
    for (const bad of [
      `http://payg.internal/t/${A}/p/av-provider`,
      `https://payg.internal:8443/t/${A}/p/av-provider`,
      `https://user:pw@payg.internal/t/${A}/p/av-provider`,
      `https://payg.internal.evil/t/${A}/p/av-provider`,
      `https://payg.internal/t/${A}/c/av-provider`,
      `https://payg.internal/t/${A.toUpperCase()}/p/av-provider`,
      `https://payg.internal/t/${A}/p/AV`,
      `https://payg.internal/t/${A}/p/av%2Fprovider`,
      "https://payg.internal/resources",
      "not a url",
    ])
      assert.equal(parseCanonical(bad), null, bad);
    // Dot segments are resolved by the URL parser before the check: the tenant is the one of the final path.
    assert.equal(parseCanonical(`https://payg.internal/t/${B}/p/x/../../../../t/${A}/p/av-provider`)?.tenant, A);
  });

  test("tenantConfinedFetch: refuses other tenants and non-canonical URLs before forwarding; sets X-Payg-Tenant", async () => {
    const seen: Request[] = [];
    const f = tenantConfinedFetch(A, async (input, init) => {
      seen.push(new Request(input as any, init));
      return new Response("ok");
    });
    await f(`${canonicalUrl(A, "p", "av-provider")}/resources`, { headers: { [TENANT_HEADER]: B } });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers.get(TENANT_HEADER), A, "the caller's own tenant replaces any supplied header");
    await assert.rejects(f(`${canonicalUrl(B, "p", "av-provider")}/resources`), TenantConfinementError);
    await assert.rejects(f("https://example.com/"), TenantConfinementError);
    await assert.rejects(f("http://127.0.0.1:8402/resources"), TenantConfinementError);
    assert.equal(seen.length, 1, "nothing refused was forwarded");
  });

  test("isInternalPath catches encoded and case variants", () => {
    for (const p of [
      "/internal/introspect",
      "/internal",
      "/Internal/x",
      "/%69nternal/introspect",
      "/%2569nternal/x",
      "//internal/x",
      "/%zz",
    ])
      assert.equal(isInternalPath(p), true, p);
    for (const p of ["", "/resources", "/rentals/internal", "/internals"]) assert.equal(isInternalPath(p), false, p);
  });
});

describe("Task 015 CF-2: secrets, guard and MOCK-only configuration", () => {
  const master = "m".repeat(32);

  test("introspection secret: HKDF per <tenant>/<providerId>, deterministic, distinct, master required", () => {
    const s = introspectSecretFor(master, A, "av-provider");
    assert.match(s, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(s, introspectSecretFor(master, A, "av-provider"));
    assert.notEqual(s, introspectSecretFor(master, B, "av-provider"));
    assert.notEqual(s, introspectSecretFor(master, A, "venue-provider"));
    assert.notEqual(s, introspectSecretFor("n".repeat(32), A, "av-provider"));
    assert.throws(() => introspectSecretFor("short", A, "av-provider"), WorkerSecretError);
    assert.throws(() => introspectSecretFor(undefined as unknown as string, A, "av-provider"), WorkerSecretError);
  });

  test("assertMockOnlyEnv refuses settlement URLs and live/TestNet settings", () => {
    assertMockOnlyEnv({ INTROSPECT_MASTER: master });
    assertMockOnlyEnv({ PAYG_PAYMENT_MODE: "mock" });
    const code = (env: Record<string, unknown>) => {
      try {
        assertMockOnlyEnv(env);
        return null;
      } catch (e) {
        assert.ok(e instanceof WorkersConfigError);
        return e.code;
      }
    };
    for (const k of ["FACILITATOR_URL", "ALGOD_URL", "INDEXER_URL"])
      assert.equal(code({ [k]: "http://127.0.0.1:1" }), "SETTLEMENT_URL_NOT_ALLOWED");
    for (const k of ["PROVIDER_LIVE_SETTLEMENT", "PROVIDER_LIVE_ACK", "PAYG_LIVE_ACK", "PAYG_KEYSTORE_PATH"])
      assert.equal(code({ [k]: "x" }), "LIVE_MODE_NOT_AUTHORIZED");
    assert.equal(code({ PAYG_PAYMENT_MODE: "live" }), "LIVE_MODE_NOT_AUTHORIZED");
  });

  test("installFetchGuard refuses every URL fetch and is idempotent (restored after the test)", async () => {
    const original = globalThis.fetch;
    try {
      installFetchGuard();
      const guarded = globalThis.fetch;
      installFetchGuard();
      assert.equal(globalThis.fetch, guarded);
      for (const u of ["https://example.com/", "http://127.0.0.1:1/", new URL("https://payg.internal/x")])
        await assert.rejects(fetch(u as any), (e: any) => e.code === "NETWORK_REFUSED");
    } finally {
      globalThis.fetch = original;
    }
  });

  test("bundled topology: the four example providers, each with a device", () => {
    assert.deepEqual([...PROVIDERS.keys()].sort(), ["ads-provider", "av-provider", "livestream-provider", "venue-provider"]);
    for (const id of PROVIDERS.keys()) assert.equal(hasDevice(id), true, id);
  });
});
