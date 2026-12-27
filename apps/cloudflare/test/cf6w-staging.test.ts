// Task 015 CF-6W: smoke test of the MOCK staging Worker (payg-staging) and its preflight. Local only:
// Miniflare (workerd) with the deploy config's layout (staging-layout.ts), in-memory storage, random
// secrets per run, every outbound request recorded and refused. No wrangler, no Cloudflare account, no
// network, no deploy.
//   npm run payg:cf-smoke
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { privateTempDir } from "../../rental-server/test/helpers.ts";
import { buildStagingWorker } from "../src/build.ts";
import { cfPreflight, checkBundle, checkConfig, checkEnv } from "../src/staging/preflight.ts";
import {
  parseStagingJsonc,
  renderStagingWranglerJsonc,
  STAGING,
  STAGING_ROLE,
  STAGING_WRANGLER_FILE,
  stagingWorkers,
  stagingWranglerConfig,
} from "../src/staging/staging-layout.ts";
import { COMPOSITES, PROVIDERS } from "../src/topology.ts";

const ORIGIN = STAGING.origin;
const OWNER = STAGING.accessAllowedEmails[0];
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
/** An Access-shaped JWT (the front checks shape and claims only; Access itself is the authenticator). */
const accessJwt = (email: string, exp = Math.floor(Date.now() / 1000) + 3600) =>
  `${b64({ alg: "RS256", kid: "test" })}.${b64({ email, exp, aud: ["test"] })}.${randomBytes(16).toString("base64url")}`;
const asOwner = (extra: Record<string, string> = {}) => ({
  "cf-access-jwt-assertion": accessJwt(OWNER),
  "cf-access-authenticated-user-email": OWNER,
  ...extra,
});

const built = buildStagingWorker({ outDir: privateTempDir("payg-cf6w-build-") });

async function startStaging(o: { env?: Record<string, string>; secrets?: Record<string, string> } = {}) {
  const { script, assetsDir } = await built;
  const outbound: string[] = [];
  const outboundService = (req: Request) => {
    outbound.push(req.url);
    return new Response("CF-6W smoke: outbound network refused", { status: 599 });
  };
  const secrets = o.secrets ?? {
    INTROSPECT_MASTER: randomBytes(32).toString("base64url"),
    COMPOSITE_SEAL_SECRET: randomBytes(32).toString("base64url"),
  };
  const mf = new Miniflare(
    convertV4MiniflareOptions({ workers: stagingWorkers({ script, assetsDir, secrets, env: o.env, outboundService }) } as any),
  );
  await mf.ready;
  const fetch = (path: string, init: RequestInit = {}) => mf.dispatchFetch(`${ORIGIN}${path}`, init as any) as unknown as Promise<Response>;
  return { mf, outbound, fetch, secretValues: Object.values(secrets), close: () => mf.dispose() };
}

describe("Task 015 CF-6W: deploy config", () => {
  test("the committed wrangler.jsonc is the rendered layout (regenerate: node --import tsx apps/cloudflare/src/generate.ts --write)", () => {
    assert.equal(readFileSync(STAGING_WRANGLER_FILE, "utf8"), renderStagingWranglerJsonc());
  });

  test("MOCK-only vars, no secret value, no account, one Access-protected custom domain, no workers.dev/preview", () => {
    const c = parseStagingJsonc(readFileSync(STAGING_WRANGLER_FILE, "utf8")) as any;
    assert.equal(c.name, "payg-staging");
    assert.equal(c.vars.PAYG_PAYMENT_MODE, "mock");
    assert.equal(c.vars.PAYG_DEPLOY_ENV, "staging");
    assert.equal(c.account_id, undefined);
    for (const s of STAGING_ROLE.secrets) assert.equal(c.vars[s], undefined);
    assert.deepEqual(c.routes, [{ pattern: "payg.egpivo.dev", custom_domain: true }]);
    assert.equal(c.workers_dev, false);
    assert.equal(c.preview_urls, false);
    assert.ok(
      c.services.every((s: any) => s.service === "payg-staging"),
      "only self service bindings",
    );
    assert.deepEqual(c.durable_objects.bindings.map((b: any) => b.class_name).sort(), [
      "CompositeDO",
      "DeviceDO",
      "MockFacilitatorDO",
      "ProviderDO",
    ]);
    for (const k of ["kv_namespaces", "d1_databases", "r2_buckets", "queues", "ai", "browser"]) assert.equal(c[k], undefined, k);
  });
});

describe("Task 015 CF-6W: preflight (npm run payg:cf-preflight)", () => {
  test("passes on the committed config and the real bundle", async () => {
    const r = await cfPreflight({ env: {}, outDir: privateTempDir("payg-cf6w-pf-") });
    assert.deepEqual(r.refusals, []);
    assert.equal(r.ok, true);
    assert.match(r.bundle!.sha256, /^[0-9a-f]{64}$/);
  });

  const reviewed = () => structuredClone(stagingWranglerConfig()) as any;
  const cases: [string, (c: any) => void, string][] = [
    ["payment mode live", (c) => (c.vars.PAYG_PAYMENT_MODE = "live"), "CF6W_LIVE_SETTING"],
    ["deploy env production", (c) => (c.vars.PAYG_DEPLOY_ENV = "production"), "CF6W_LIVE_SETTING"],
    ["live ack var", (c) => (c.vars.PAYG_LIVE_ACK = "x"), "CF6W_LIVE_SETTING"],
    ["provider live settlement", (c) => (c.vars.PROVIDER_LIVE_SETTLEMENT = "1"), "CF6W_LIVE_SETTING"],
    ["TestNet node endpoint", (c) => (c.vars.NODE = "https://testnet-api.algonode.cloud"), "CF6W_LIVE_SETTING"],
    ["facilitator URL", (c) => (c.vars.FACILITATOR_URL = "https://facilitator.example"), "CF6W_SETTLEMENT_CONFIGURED"],
    ["algod URL", (c) => (c.vars.PAYG_ALGOD_URL = "http://127.0.0.1:4001"), "CF6W_SETTLEMENT_CONFIGURED"],
    ["any other URL", (c) => (c.vars.WEBHOOK = "https://hooks.example/x"), "CF6W_SETTLEMENT_CONFIGURED"],
    ["mnemonic var", (c) => (c.vars.PAYER_MNEMONIC = "abandon"), "CF6W_SIGNER_CONFIGURED"],
    ["signer var", (c) => (c.vars.SIGNER_KEY = "k"), "CF6W_SIGNER_CONFIGURED"],
    ["secret as var", (c) => (c.vars.INTROSPECT_MASTER = "x".repeat(40)), "CF6W_SECRET_IN_CONFIG"],
    ["remote MCP origin", (c) => (c.vars.MCP_ORIGIN = "https://payg.egpivo.dev"), "CF6W_REMOTE_MCP"],
    ["RenterDO class", (c) => c.durable_objects.bindings.push({ name: "RENTER_DO", class_name: "RenterDO" }), "CF6W_REMOTE_MCP"],
    ["OAuth KV", (c) => (c.kv_namespaces = [{ binding: "OAUTH_KV", id: "x" }]), "CF6W_REMOTE_MCP"],
    ["binding to another Worker", (c) => c.services.push({ binding: "SITE", service: "egpivo-site-react" }), "CF6W_NETWORK_CAPABILITY"],
    ["D1 database", (c) => (c.d1_databases = [{ binding: "DB", database_id: "x" }]), "CF6W_NETWORK_CAPABILITY"],
    ["browser rendering", (c) => (c.browser = { binding: "B" }), "CF6W_NETWORK_CAPABILITY"],
    ["workers.dev on", (c) => (c.workers_dev = true), "CF6W_PUBLIC_SURFACE"],
    ["preview URLs on", (c) => (c.preview_urls = true), "CF6W_PUBLIC_SURFACE"],
    ["apex route", (c) => c.routes.push({ pattern: "egpivo.dev", custom_domain: true }), "CF6W_PUBLIC_SURFACE"],
    ["wildcard route", (c) => (c.routes = [{ pattern: "*.egpivo.dev/*", zone_name: "egpivo.dev" }]), "CF6W_PUBLIC_SURFACE"],
    ["named env", (c) => (c.env = { prod: {} }), "CF6W_PUBLIC_SURFACE"],
    ["unknown key", (c) => (c.placement = { mode: "smart" }), "CF6W_UNREVIEWED_SETTING"],
    ["allow-list widened", (c) => (c.vars.ACCESS_ALLOWED_EMAILS = "egpivo@gmail.com,someone@example.com"), "CF6W_UNREVIEWED_SETTING"],
    ["keep dashboard vars", (c) => (c.keep_vars = true), "CF6W_UNREVIEWED_SETTING"],
  ];
  for (const [name, mutate, code] of cases)
    test(`refuses: ${name} -> ${code}`, () => {
      const c = reviewed();
      mutate(c);
      const r = checkConfig(c);
      assert.ok(
        r.some((x) => x.code === code),
        JSON.stringify(r),
      );
      for (const x of r) assert.ok(!/abandon|x{40}|hooks\.example\/x/.test(x.detail), "no value in a report");
    });

  test("the reviewed config itself has no refusal", () => assert.deepEqual(checkConfig(reviewed()), []));

  test("refuses live/settlement/signer settings in the deploying shell, without echoing values", () => {
    for (const [k, v, code] of [
      ["PAYG_LIVE_ACK", "gate-e1:testnet:0123", "CF6W_LIVE_SETTING"],
      ["PAYG_PAYMENT_MODE", "testnet", "CF6W_LIVE_SETTING"],
      ["ALGOD_URL", "https://mainnet-api.algonode.cloud", "CF6W_SETTLEMENT_CONFIGURED"],
      ["PAYG_MNEMONIC", "abandon abandon", "CF6W_SIGNER_CONFIGURED"],
      ["PAYG_KEYSTORE", "/tmp/k.json", "CF6W_LIVE_SETTING"],
    ] as const) {
      const r = checkEnv({ [k]: v });
      assert.ok(
        r.some((x) => x.code === code),
        `${k}: ${JSON.stringify(r)}`,
      );
      assert.ok(!JSON.stringify(r).includes(v), "no value in a report");
    }
    assert.deepEqual(checkEnv({ PATH: "/usr/bin", CLOUDFLARE_ACCOUNT_ID: "0".repeat(32), PAYG_PAYMENT_MODE: "mock" }), []);
  });

  test("refuses a config file that is not plain JSON, and a .dev.vars with live settings", async () => {
    const dir = privateTempDir("payg-cf6w-cfg-");
    const bad = join(dir, "wrangler.jsonc");
    writeFileSync(bad, '{ "name": "payg-staging", /* block comment */ }');
    let r = await cfPreflight({ configPath: bad, env: {}, skipBundle: true });
    assert.ok(r.refusals.some((x) => x.code === "CF6W_CONFIG_INVALID"));
    const sub = join(dir, "ok");
    mkdirSync(sub);
    writeFileSync(join(sub, "wrangler.jsonc"), renderStagingWranglerJsonc());
    writeFileSync(join(sub, ".dev.vars"), "PROVIDER_LIVE_ACK=1\nRENTER_SEAL_SECRET=abc\n");
    r = await cfPreflight({ configPath: join(sub, "wrangler.jsonc"), env: {}, skipBundle: true });
    assert.ok(r.refusals.some((x) => x.code === "CF6W_LIVE_SETTING" && x.detail.startsWith(".dev.vars")));
    assert.ok(r.refusals.some((x) => x.code === "CF6W_REMOTE_MCP"));
  });

  test("bundle scan: refuses the payment core, payg-mcp, test-only code and socket imports", async () => {
    const { script } = await built;
    const text = readFileSync(script.path, "utf8");
    assert.deepEqual(checkBundle(text, script.inputs, script.externals), []);
    const codes = (rs: { code: string }[]) => rs.map((x) => x.code);
    assert.ok(
      codes(checkBundle(text, [...script.inputs, "apps/rental-mcp/src/payments/coordinator.ts"], script.externals)).includes(
        "CF6W_PAYMENT_CORE_IN_BUNDLE",
      ),
    );
    assert.ok(
      codes(checkBundle(text, [...script.inputs, "apps/cloudflare/src/mcp/renter-do.ts"], script.externals)).includes("CF6W_REMOTE_MCP"),
    );
    assert.ok(codes(checkBundle(`${text}\ndumpTables`, script.inputs, script.externals)).includes("CF6W_TEST_CODE_IN_BUNDLE"));
    assert.ok(codes(checkBundle(text, script.inputs, [...script.externals, "cloudflare:sockets"])).includes("CF6W_NETWORK_CAPABILITY"));
    assert.ok(codes(checkBundle(`${text}\nclass RenterDO {}`, script.inputs, script.externals)).includes("CF6W_REMOTE_MCP"));
  });
});

describe("Task 015 CF-6W: payg-staging in Miniflare (smoke)", () => {
  let s: Awaited<ReturnType<typeof startStaging>>;
  before(async () => {
    s = await startStaging();
  });
  after(() => s?.close());

  test("the dashboard page and static files, behind the Access identity", async () => {
    const res = await s.fetch("/", { headers: asOwner() });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    assert.match(await res.text(), /<html/i);
    for (const p of ["/app.js", "/present.js", "/app.css", "/index.html"]) {
      const r = await s.fetch(p, { headers: asOwner() });
      assert.equal(r.status, 200, p);
      await r.arrayBuffer();
    }
  });

  test("without the Access headers, with another identity, or with an expired/inconsistent token: 403", async () => {
    const cases: Record<string, string>[] = [
      {},
      { "cf-access-authenticated-user-email": OWNER },
      { "cf-access-jwt-assertion": accessJwt(OWNER) },
      { "cf-access-jwt-assertion": accessJwt("someone@example.com"), "cf-access-authenticated-user-email": "someone@example.com" },
      { "cf-access-jwt-assertion": accessJwt("someone@example.com"), "cf-access-authenticated-user-email": OWNER },
      { "cf-access-jwt-assertion": accessJwt(OWNER, 1000), "cf-access-authenticated-user-email": OWNER },
      { "cf-access-jwt-assertion": "not-a-jwt", "cf-access-authenticated-user-email": OWNER },
    ];
    for (const h of cases)
      for (const p of ["/", "/api/rentals", "/healthz", "/app.js"]) {
        const r = await s.fetch(p, { headers: h });
        assert.equal(r.status, 403, `${p} ${JSON.stringify(Object.keys(h))}`);
        assert.equal(((await r.json()) as any).code, "ACCESS_REQUIRED");
      }
  });

  test("GET only: every other method 405 (HEAD included)", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
      const r = await s.fetch("/api/rentals", {
        method,
        headers: asOwner(),
        ...(method === "POST" || method === "PUT" ? { body: "{}" } : {}),
      });
      assert.equal(r.status, 405, method);
      assert.equal(r.headers.get("allow"), "GET");
      await r.arrayBuffer();
    }
  });

  test("Host and Origin checks", async () => {
    const r1 = await s.mf.dispatchFetch("https://evil.example/", { headers: asOwner() } as any);
    assert.equal(r1.status, 403);
    assert.equal(((await r1.json()) as any).code, "FORBIDDEN_HOST");
    const r2 = await s.fetch("/api/policy", { headers: asOwner({ origin: "https://evil.example" }) });
    assert.equal(r2.status, 403);
    assert.equal(((await r2.json()) as any).code, "FORBIDDEN_ORIGIN");
    const r3 = await s.fetch("/api/policy", { headers: asOwner({ origin: ORIGIN }) });
    assert.equal(r3.status, 200);
    await r3.arrayBuffer();
  });

  test("remote MCP and OAuth routes are not there (404)", async () => {
    for (const p of [
      "/mcp",
      "/mcp/reset",
      "/authorize",
      "/oauth/authorize",
      "/token",
      "/oauth/token",
      "/register",
      "/oauth/register",
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/login",
      "/callback",
      "/profile?p=demo",
      "/internal/introspect",
      "/t/aaaaaaaaaaaaaaaaaaaaaaaaaa/p/venue-a/resources",
      "/healthz/x",
    ]) {
      const r = await s.fetch(p, { headers: asOwner() });
      assert.equal(r.status, 404, p);
      assert.equal(((await r.json()) as any).code, "NOT_FOUND", p);
    }
  });

  test("dashboard API: MOCK envelope, RENTER_NOT_FOUND (no renter exists without the remote MCP)", async () => {
    for (const p of ["/api/rentals", "/api/policy", "/api/rentals/r-1/composition", "/api/rentals/r-1/payments"]) {
      const r = await s.fetch(p, { headers: asOwner() });
      assert.equal(r.status, 200, p);
      const body = (await r.json()) as any;
      assert.equal(body.mode, "MOCK");
      assert.equal(body.ok, false);
      assert.equal(body.code, "RENTER_NOT_FOUND");
    }
  });

  test("/healthz: every primitive and composite answers its catalogue through the router; the mock facilitator answers", async () => {
    const r = await s.fetch("/healthz", { headers: asOwner() });
    const body = (await r.json()) as any;
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.equal(body.mode, "MOCK");
    assert.equal(body.checks.facilitator, true);
    assert.deepEqual(Object.keys(body.checks.instances).sort(), [...PROVIDERS.keys(), ...COMPOSITES.keys()].sort());
    for (const [id, v] of Object.entries(body.checks.instances) as [string, any][]) {
      assert.equal(v.status, 200, id);
      assert.ok(v.resources > 0, id);
    }
  });

  test("no outbound request escaped, and no secret value in any answer", async () => {
    assert.deepEqual(s.outbound, []);
    for (const p of ["/", "/healthz", "/api/rentals", "/mcp", "/nope"]) {
      const text = await (await s.fetch(p, { headers: asOwner() })).text();
      for (const v of s.secretValues) assert.ok(!text.includes(v), p);
    }
  });
});

describe("Task 015 CF-6W: payg-staging refuses non-MOCK configuration (503, every route)", () => {
  const cases: [string, { env?: Record<string, string>; secrets?: Record<string, string> }, string][] = [
    ["PAYG_PAYMENT_MODE=live", { env: { PAYG_PAYMENT_MODE: "live" } }, "LIVE_MODE_NOT_AUTHORIZED"],
    ["PAYG_DEPLOY_ENV=production", { env: { PAYG_DEPLOY_ENV: "production" } }, "STAGING_CONFIG_INVALID"],
    ["FACILITATOR_URL", { env: { FACILITATOR_URL: "https://x.example" } }, "SETTLEMENT_URL_NOT_ALLOWED"],
    ["PROVIDER_LIVE_SETTLEMENT", { env: { PROVIDER_LIVE_SETTLEMENT: "1" } }, "LIVE_MODE_NOT_AUTHORIZED"],
    ["PAYG_KEYSTORE", { env: { PAYG_KEYSTORE: "/k" } }, "LIVE_MODE_NOT_AUTHORIZED"],
    ["MCP_ORIGIN", { env: { MCP_ORIGIN: "https://payg.egpivo.dev" } }, "REMOTE_MCP_NOT_AUTHORIZED"],
    ["a signer variable", { env: { PAYER_MNEMONIC: "abandon" } }, "SIGNER_NOT_ALLOWED"],
    ["missing INTROSPECT_MASTER", { secrets: { COMPOSITE_SEAL_SECRET: randomBytes(32).toString("base64url") } }, "WORKER_SECRET_MISSING"],
    [
      "short COMPOSITE_SEAL_SECRET",
      { secrets: { INTROSPECT_MASTER: randomBytes(32).toString("base64url"), COMPOSITE_SEAL_SECRET: "short" } },
      "WORKER_SECRET_MISSING",
    ],
    ["empty Access allow-list", { env: { ACCESS_ALLOWED_EMAILS: "" } }, "STAGING_CONFIG_INVALID"],
  ];
  for (const [name, o, code] of cases)
    test(`${name} -> 503 ${code}`, async () => {
      const s = await startStaging(o);
      try {
        for (const p of ["/", "/healthz", "/api/rentals"]) {
          const r = await s.fetch(p, { headers: asOwner() });
          assert.equal(r.status, 503, p);
          const body = (await r.json()) as any;
          assert.equal(body.error, code, p);
          assert.ok(!JSON.stringify(body).includes("abandon"));
        }
      } finally {
        await s.close();
      }
    });
});
