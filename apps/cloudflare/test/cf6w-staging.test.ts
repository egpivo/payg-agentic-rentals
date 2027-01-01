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
import { PITCH_SLIDE_COUNT } from "../src/staging/pitch-assets.ts";
import { cfPreflight, checkBundle, checkConfig, checkEnv, checkPublicAssets } from "../src/staging/preflight.ts";
import { EVIDENCE_URL, publicReadonlyOn } from "../src/staging/staging-env.ts";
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
      "DemoRenterDO",
      "DeviceDO",
      "MockFacilitatorDO",
      "ProviderDO",
    ]);
    // v1 is what the first deploy applied (version aee2fba4): unchanged. The demo renter is v2.
    assert.deepEqual(c.migrations, [
      { tag: "v1", new_sqlite_classes: ["ProviderDO", "CompositeDO", "DeviceDO", "MockFacilitatorDO"] },
      { tag: "v2", new_sqlite_classes: ["DemoRenterDO"] },
    ]);
    assert.equal(c.vars.PAYG_DEMO_DATA, "1");
    assert.equal(c.vars.PAYG_PUBLIC_READONLY, "1", "owner decision (Task A): public read-only mode on in staging");
    assert.equal(c.triggers, undefined, "no cron trigger: the demo renter is seeded lazily by its own alarm");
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
    ["demo data with live payments", (c) => (c.vars.PAYG_PAYMENT_MODE = "live"), "CF6W_DEMO_DATA_NOT_MOCK"],
    ["demo data outside staging", (c) => (c.vars.PAYG_DEPLOY_ENV = "production"), "CF6W_DEMO_DATA_NOT_MOCK"],
    ["demo data with an unreviewed value", (c) => (c.vars.PAYG_DEMO_DATA = "yes"), "CF6W_DEMO_DATA_NOT_MOCK"],
    ["the deployed v1 migration edited", (c) => c.migrations[0].new_sqlite_classes.push("DemoRenterDO"), "CF6W_UNREVIEWED_SETTING"],
    ["a cron trigger", (c) => (c.triggers = { crons: ["*/5 * * * *"] }), "CF6W_NETWORK_CAPABILITY"],
    ["public read-only with an unreviewed value", (c) => (c.vars.PAYG_PUBLIC_READONLY = "yes"), "CF6W_UNREVIEWED_SETTING"],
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
    assert.deepEqual(checkEnv({ PAYG_DEMO_DATA: "1", PAYG_PAYMENT_MODE: "mock" }), []);
    for (const env of [
      { PAYG_DEMO_DATA: "1", PAYG_PAYMENT_MODE: "testnet" },
      { PAYG_DEMO_DATA: "1", PAYG_PAYMENT_MODE: "live" },
      { PAYG_DEMO_DATA: "true" },
    ])
      assert.ok(
        checkEnv(env).some((x) => x.code === "CF6W_DEMO_DATA_NOT_MOCK"),
        JSON.stringify(env),
      );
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
    for (const p of ["/app.js", "/present.js", "/app.css", "/index.html", "/dashboard", "/landing.css"]) {
      const r = await s.fetch(p, { headers: asOwner() });
      assert.equal(r.status, 200, p);
      await r.arrayBuffer();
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

  // ---------------------------------------------------------------- MOCK demo renter (PAYG_DEMO_DATA=1)
  const getJson = async (p: string) => {
    const r = await s.fetch(p, { headers: asOwner() });
    return { status: r.status, body: (await r.json()) as any };
  };
  let seeded: any[] = [];

  test("demo renter: the first dashboard read seeds it (alarm), then /api/rentals lists the seeded rentals", async () => {
    const started = Date.now();
    let last: any = null;
    for (;;) {
      const { status, body } = await getJson("/api/rentals");
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(body.ok, true, JSON.stringify(body));
      assert.equal(body.mode, "MOCK");
      last = body.data;
      if (last.demo.status !== "seeding") break;
      assert.ok(Date.now() - started < 100_000, `still seeding: ${JSON.stringify(last)}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    console.log(
      `demo renter seeded in ${Date.now() - started} ms: ${JSON.stringify(last.items.map((x: any) => [x.resourceId, x.state, x.category]))}`,
    );
    assert.equal(last.demo.status, "done", JSON.stringify(last));
    seeded = last.items;
    const by = (resourceId: string) => seeded.filter((x) => x.resourceId === resourceId);
    assert.equal(seeded.length, 3, JSON.stringify(seeded));
    // reserve, then cancel the unpaid hold
    assert.equal(by("ad-slot-01").length, 1);
    assert.deepEqual(
      [by("ad-slot-01")[0].state, by("ad-slot-01")[0].category, by("ad-slot-01")[0].activation],
      ["EXPIRED", "ended", "none"],
    );
    // reserve, pay, activate, use, release
    assert.deepEqual([by("room-01")[0].state, by("room-01")[0].category, by("room-01")[0].activation], ["ENDED", "ended", "released"]);
    // the rental of rentals through CompositeDO, still ACTIVE
    const c = by("campaign-01")[0];
    assert.deepEqual([c.state, c.category, c.activation, c.compositeState], ["ACTIVE", "active", "active", "ACTIVE"]);
    for (const x of seeded) {
      assert.equal(x.freshness, "LIVE");
      assert.equal(x.reservation, "reserved");
      assert.match(x.rentalId, /^[A-Za-z0-9_.:-]+$/);
    }
    assert.deepEqual(last.counts, { active: 1, ended: 2 });
  });

  test("demo renter: composition of the rental of rentals (A -> B -> venue/av/livestream, A -> ads), all ACTIVE", async () => {
    const c = seeded.find((x) => x.resourceId === "campaign-01");
    const { status, body } = await getJson(`/api/rentals/${c.rentalId}/composition`);
    assert.equal(status, 200);
    assert.equal(body.ok, true, JSON.stringify(body));
    const root = body.data.root;
    assert.equal(root.kind, "composite");
    assert.equal(root.rentalStatus, "ACTIVE");
    assert.equal(body.data.summary.leaves, 4);
    assert.equal(body.data.summary.activeLive, 4);
    const leaves: any[] = [];
    const walk = (n: any) => (n.children.length ? n.children.forEach(walk) : leaves.push(n));
    walk(root);
    assert.deepEqual(leaves.map((l) => l.resourceId).sort(), ["ad-slot-01", "room-01", "room-01", "stream-slot-01"]);
    // primitive composition (released venue rental)
    const v = seeded.find((x) => x.resourceId === "room-01");
    const pv = await getJson(`/api/rentals/${v.rentalId}/composition`);
    assert.equal(pv.body.ok, true);
    assert.equal(pv.body.data.root.kind, "primitive");
    assert.equal(pv.body.data.root.rentalStatus, "ENDED");
  });

  test("demo renter: payments are MOCK settlements; the customer's row matches the provider's confirmed record", async () => {
    for (const resourceId of ["campaign-01", "room-01"]) {
      const it = seeded.find((x) => x.resourceId === resourceId);
      const { body } = await getJson(`/api/rentals/${it.rentalId}/payments`);
      assert.equal(body.ok, true, JSON.stringify(body));
      assert.equal(body.data.customer.length, 1, resourceId);
      const cust = body.data.customer[0];
      assert.equal(cust.state, "confirmed");
      assert.equal(cust.settlement, "mock");
      assert.deepEqual(
        cust.history.map((h: any) => h.state).filter((x: string) => x !== "submitted"),
        ["signed", "confirmed"],
      );
      assert.equal(body.data.provider.freshness, "LIVE");
      const prov = body.data.provider.payments.find((p: any) => p.txId === cust.txId);
      assert.ok(prov, `${resourceId}: provider record for the customer's txId`);
      assert.equal(prov.status, "confirmed");
      assert.equal(prov.evidenceSource, "mock");
      assert.equal(prov.explorerUrl, null);
      assert.match(body.data.note, /^MOCK:/);
    }
    const ads = seeded.find((x) => x.resourceId === "ad-slot-01");
    const none = await getJson(`/api/rentals/${ads.rentalId}/payments`);
    assert.deepEqual(none.body.data.customer, [], "the cancelled hold was never paid");
    const policy = await getJson("/api/policy");
    assert.equal(policy.body.ok, true);
    assert.equal(policy.body.mode, "MOCK");
    assert.equal(policy.body.data.paymentsAllowed, false);
    assert.equal(policy.body.data.capability, "readonly");
  });

  test("demo renter: idempotent (later reads never seed again), unknown ids and bad queries refused, still GET only", async () => {
    for (let i = 0; i < 3; i++) {
      const { body } = await getJson("/api/rentals");
      assert.equal(body.data.demo.status, "done");
      assert.deepEqual(body.data.items.map((x: any) => x.rentalId).sort(), seeded.map((x) => x.rentalId).sort());
    }
    const unknown = await getJson("/api/rentals/rnt_unknown/composition");
    assert.equal(unknown.body.code, "NO_CREDENTIAL");
    for (const q of ["?category=nope", "?limit=0", "?limit=51", "?cursor=nope%2F"]) {
      const r = await getJson(`/api/rentals${q}`);
      assert.ok(r.status === 400 || r.body.code === "BAD_CURSOR", `${q}: ${JSON.stringify(r.body)}`);
    }
    const active = await getJson("/api/rentals?category=active");
    assert.deepEqual(
      active.body.data.items.map((x: any) => x.resourceId),
      ["campaign-01"],
    );
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const r = await s.fetch("/api/rentals", { method, headers: asOwner(), ...(method === "DELETE" ? {} : { body: "{}" }) });
      assert.equal(r.status, 405, method);
      await r.arrayBuffer();
    }
    const after = await getJson("/api/rentals");
    assert.equal(after.body.data.items.length, 3, "a write attempt changed nothing");
  });

  test("no outbound request escaped, and no secret value in any answer", async () => {
    assert.deepEqual(s.outbound, []);
    const paths = ["/", "/healthz", "/api/rentals", "/api/policy", "/mcp", "/nope"];
    for (const x of seeded) paths.push(`/api/rentals/${x.rentalId}/composition`, `/api/rentals/${x.rentalId}/payments`);
    for (const p of paths) {
      const text = await (await s.fetch(p, { headers: asOwner() })).text();
      for (const v of s.secretValues) assert.ok(!text.includes(v), p);
      // No renterKey, access token, signed payment or sealed value of the demo renter is ever returned.
      assert.ok(!/renterKey|accessToken|"header"|enc:v1:|PAYMENT-SIGNATURE|key_b64/i.test(text), p);
    }
  });
});

describe("Task 015 CF-6W: demo renter lazy trigger (fresh instance)", () => {
  test("/healthz and static files do not seed; the first API read starts the plan and answers at once; the alarm finishes it", async () => {
    const s = await startStaging();
    try {
      for (const p of ["/", "/healthz", "/app.js"]) await (await s.fetch(p, { headers: asOwner() })).arrayBuffer();
      const first = (await (await s.fetch("/api/rentals", { headers: asOwner() })).json()) as any;
      assert.equal(first.ok, true);
      assert.equal(first.data.demo.status, "seeding", JSON.stringify(first));
      assert.deepEqual(first.data.items, [], "nothing existed before the first read");
      const started = Date.now();
      let body: any = first;
      while (body.data.demo.status === "seeding") {
        assert.ok(Date.now() - started < 100_000, "seeding did not finish");
        await new Promise((r) => setTimeout(r, 500));
        body = (await (await s.fetch("/api/rentals", { headers: asOwner() })).json()) as any;
      }
      console.log(`fresh instance: demo renter seeded ${Date.now() - started} ms after the first read`);
      assert.equal(body.data.demo.status, "done");
      assert.equal(body.data.items.length, 3);
      assert.deepEqual(s.outbound, []);
    } finally {
      await s.close();
    }
  });
});

describe("Task 015 CF-6W: PAYG_DEMO_DATA=0 (demo renter off)", () => {
  let s: Awaited<ReturnType<typeof startStaging>>;
  before(async () => {
    s = await startStaging({ env: { PAYG_DEMO_DATA: "0" } });
  });
  after(() => s?.close());

  test("dashboard API: MOCK envelope, RENTER_NOT_FOUND (no renter without the remote MCP or the demo renter)", async () => {
    for (const p of ["/api/rentals", "/api/policy", "/api/rentals/r-1/composition", "/api/rentals/r-1/payments"]) {
      const r = await s.fetch(p, { headers: asOwner() });
      assert.equal(r.status, 200, p);
      const body = (await r.json()) as any;
      assert.equal(body.mode, "MOCK");
      assert.equal(body.ok, false);
      assert.equal(body.code, "RENTER_NOT_FOUND");
    }
  });
});

describe("Task 015 CF-6W: payg-staging refuses non-MOCK configuration (503, every route)", () => {
  const cases: [string, { env?: Record<string, string>; secrets?: Record<string, string> }, string][] = [
    // With the reviewed PAYG_DEMO_DATA=1, a non-MOCK setting is refused as a demo renter outside MOCK.
    ["PAYG_PAYMENT_MODE=live (demo data on)", { env: { PAYG_PAYMENT_MODE: "live" } }, "DEMO_DATA_NOT_MOCK"],
    ["PAYG_DEPLOY_ENV=production (demo data on)", { env: { PAYG_DEPLOY_ENV: "production" } }, "DEMO_DATA_NOT_MOCK"],
    ["PAYG_PAYMENT_MODE=live (demo data off)", { env: { PAYG_PAYMENT_MODE: "live", PAYG_DEMO_DATA: "0" } }, "LIVE_MODE_NOT_AUTHORIZED"],
    [
      "PAYG_DEPLOY_ENV=production (demo data off)",
      { env: { PAYG_DEPLOY_ENV: "production", PAYG_DEMO_DATA: "0" } },
      "STAGING_CONFIG_INVALID",
    ],
    ["PAYG_DEMO_DATA with an unreviewed value", { env: { PAYG_DEMO_DATA: "yes" } }, "STAGING_CONFIG_INVALID"],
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
    ["PAYG_PUBLIC_READONLY with an unreviewed value", { env: { PAYG_PUBLIC_READONLY: "yes" } }, "STAGING_CONFIG_INVALID"],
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

describe("Task A: public read-only mode on (PAYG_PUBLIC_READONLY=1, the reviewed config), no Access headers", () => {
  let s: Awaited<ReturnType<typeof startStaging>>;
  before(async () => {
    s = await startStaging();
  });
  after(() => s?.close());

  test("GET / and GET /api/rentals: 200 without the Access headers", async () => {
    const page = await s.fetch("/");
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<html/i);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.equal(page.headers.get("access-control-allow-origin"), null);
    const api = await s.fetch("/api/rentals");
    assert.equal(api.status, 200);
    const body = (await api.json()) as any;
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.mode, "MOCK");
    assert.equal(api.headers.get("access-control-allow-origin"), null);
  });

  test("POST, PUT, DELETE and HEAD: 405 (Allow: GET)", async () => {
    for (const p of ["/", "/api/rentals"])
      for (const method of ["POST", "PUT", "DELETE", "HEAD"]) {
        const r = await s.fetch(p, { method, ...(method === "POST" || method === "PUT" ? { body: "{}" } : {}) });
        assert.equal(r.status, 405, `${method} ${p}`);
        assert.equal(r.headers.get("allow"), "GET");
        await r.arrayBuffer();
      }
  });

  test("/mcp, /authorize and /token: 404", async () => {
    for (const p of ["/mcp", "/authorize", "/token"]) {
      const r = await s.fetch(p);
      assert.equal(r.status, 404, p);
      assert.equal(((await r.json()) as any).code, "NOT_FOUND", p);
    }
  });

  test("Host and Origin checks still apply: 403", async () => {
    const r1 = await s.mf.dispatchFetch("https://evil.example/");
    assert.equal(r1.status, 403);
    assert.equal(((await r1.json()) as any).code, "FORBIDDEN_HOST");
    const r2 = await s.fetch("/api/policy", { headers: { origin: "https://evil.example" } });
    assert.equal(r2.status, 403);
    assert.equal(((await r2.json()) as any).code, "FORBIDDEN_ORIGIN");
  });
});

describe("Task 016: landing page at /, dashboard at /dashboard, /evidence redirect (public read-only mode)", () => {
  let s: Awaited<ReturnType<typeof startStaging>>;
  before(async () => {
    s = await startStaging();
  });
  after(() => s?.close());

  test("/ is the landing page (What, How, Proof, MOCK disclosure); it links the dashboard and evidence", async () => {
    const r = await s.fetch("/");
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    const html = await r.text();
    assert.match(html, /Renting is a lifecycle, not a payment\./);
    for (const id of ["hero", "what", "how", "architecture", "demo", "proof", "pitch", "disclosure"])
      assert.match(html, new RegExp(`data-testid="${id}"`), id);
    assert.match(html, /href="\/pitch"/);
    assert.match(html, /href="\/payg-pitch-deck\.pdf"/);
    assert.match(html, /MOCK settlement/);
    assert.match(html, /href="\/dashboard"/);
    assert.match(html, /href="\/evidence"/);
    assert.match(html, /href="https:\/\/www\.youtube\.com\/watch\?v=whQJi_HeD0A"/, "main demo video");
    assert.match(html, /href="https:\/\/youtu\.be\/H5p2Bp3wejw">Race Update 01 — /, "Race Update 01 link");
    assert.doesNotMatch(html, /<script/i, "static page: no scripts");
    assert.doesNotMatch(html, /<form|<input|wallet-connect|\/mcp/i, "no forms, wallets or agent endpoint");
  });

  test("/dashboard and /index.html serve the unchanged dashboard", async () => {
    const a = await (await s.fetch("/dashboard")).text();
    const b = await (await s.fetch("/index.html")).text();
    assert.equal(a, b);
    assert.match(a, /Rental Operations Console/);
    assert.match(a, /data-testid="mock-banner"/);
  });

  test("/evidence: 302 to the fixed evidence map on GitHub, no body", async () => {
    const r = await s.fetch("/evidence", { redirect: "manual" });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), EVIDENCE_URL);
    assert.equal(EVIDENCE_URL, "https://github.com/egpivo/payg-agentic-rentals/blob/main/docs/submission/evidence-map.md");
    await r.arrayBuffer();
  });

  test("new routes are GET only, and the API and 404s are unchanged", async () => {
    for (const p of ["/", "/dashboard", "/evidence", "/landing.css"]) {
      const r = await s.fetch(p, { method: "POST", body: "{}" });
      assert.equal(r.status, 405, p);
      await r.arrayBuffer();
    }
    assert.equal((await s.fetch("/api/rentals")).status, 200);
    for (const p of ["/mcp", "/landing.html", "/evidence/x", "/dashboard/"]) {
      const r = await s.fetch(p);
      assert.equal(r.status, 404, p);
      await r.arrayBuffer();
    }
  });
});

describe("Favicon: the PAYG logo icons (public read-only mode)", () => {
  let s: Awaited<ReturnType<typeof startStaging>>;
  before(async () => {
    s = await startStaging();
  });
  after(() => s?.close());
  const ICONS: [string, string][] = [
    ["/favicon.ico", "image/x-icon"],
    ["/favicon-16.png", "image/png"],
    ["/favicon-32.png", "image/png"],
    ["/apple-touch-icon.png", "image/png"],
    ["/icon-512.png", "image/png"],
  ];

  test("GET 200 with the right type, the security headers and the committed bytes; small files only", async () => {
    let total = 0;
    for (const [p, type] of ICONS) {
      const r = await s.fetch(p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get("content-type"), type, p);
      assert.match(r.headers.get("content-security-policy") ?? "", /default-src 'none'/, p);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff", p);
      assert.equal(r.headers.get("access-control-allow-origin"), null, p);
      const body = Buffer.from(await r.arrayBuffer());
      assert.deepEqual(body, readFileSync(join(import.meta.dirname, "../src/staging/icons", p.slice(1))), p);
      total += body.length;
    }
    assert.ok(total < 128 * 1024, `icons total ${total} bytes`);
    const ico = Buffer.from(await (await s.fetch("/favicon.ico")).arrayBuffer());
    assert.deepEqual([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)], [0, 1, 3], "ICO header, 3 images");
    assert.deepEqual([ico[6], ico[22], ico[38]], [16, 32, 48], "16/32/48");
  });

  test("favicon-16.png is the 16x16 PNG entry of favicon.ico (same identity)", async () => {
    const png = Buffer.from(await (await s.fetch("/favicon-16.png")).arrayBuffer());
    const ico = readFileSync(join(import.meta.dirname, "../src/staging/icons/favicon.ico"));
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [16, 16]);
    assert.deepEqual(png, ico.subarray(ico.readUInt32LE(6 + 12), ico.readUInt32LE(6 + 12) + ico.readUInt32LE(6 + 8)));
  });

  test("og-image.png: 1200x630 PNG, committed bytes, security headers", async () => {
    const r = await s.fetch("/og-image.png");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "image/png");
    assert.match(r.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    const body = Buffer.from(await r.arrayBuffer());
    assert.deepEqual(body, readFileSync(join(import.meta.dirname, "../src/staging/icons/og-image.png")));
    assert.deepEqual([body.readUInt32BE(16), body.readUInt32BE(20)], [1200, 630]);
    assert.ok(body.length < 256 * 1024, `og-image ${body.length} bytes`);
  });

  test("the landing page, /pitch and the dashboard carry icon links and share metadata", async () => {
    for (const [p, url] of [
      ["/", "https://payg.egpivo.dev/"],
      ["/pitch", "https://payg.egpivo.dev/pitch"],
      ["/dashboard", "https://payg.egpivo.dev/dashboard"],
    ]) {
      const html = await (await s.fetch(p)).text();
      assert.match(html, /<link rel="icon" type="image\/png" sizes="16x16" href="\/favicon-16\.png"/, p);
      assert.match(html, /<meta name="theme-color" content="#0b0d10"/, p);
      assert.match(html, /<meta property="og:title" content="[^"]+"/, p);
      assert.match(html, /<meta property="og:description" content="[^"]+"/, p);
      assert.match(html, /<meta property="og:image" content="https:\/\/payg\.egpivo\.dev\/og-image\.png"/, p);
      assert.ok(html.includes(`<meta property="og:url" content="${url}"`), p);
      assert.match(html, /<meta name="twitter:card" content="summary_large_image"/, p);
    }
  });

  test("the landing page and the dashboard link the icons", async () => {
    for (const p of ["/", "/pitch", "/dashboard"]) {
      const html = await (await s.fetch(p)).text();
      assert.match(html, /<link rel="icon" href="\/favicon\.ico"/, p);
      assert.match(html, /<link rel="icon" type="image\/png" sizes="32x32" href="\/favicon-32\.png"/, p);
      assert.match(html, /<link rel="apple-touch-icon" sizes="180x180" href="\/apple-touch-icon\.png"/, p);
    }
  });

  test("icons keep every rule: GET only, Host and Origin 403", async () => {
    for (const [p] of ICONS) {
      const r = await s.fetch(p, { method: "POST", body: "{}" });
      assert.equal(r.status, 405, p);
      assert.equal(r.headers.get("allow"), "GET", p);
      await r.arrayBuffer();
      const o = await s.fetch(p, { headers: { origin: "https://evil.example" } });
      assert.equal(o.status, 403, p);
      assert.equal(((await o.json()) as any).code, "FORBIDDEN_ORIGIN", p);
    }
    const h = await s.mf.dispatchFetch("https://evil.example/favicon.ico");
    assert.equal(h.status, 403);
    assert.equal(((await h.json()) as any).code, "FORBIDDEN_HOST");
  });
});

describe("Pitch deck: the interactive /pitch, /payg-pitch-deck.pdf and the slide images (public read-only mode)", () => {
  let s: Awaited<ReturnType<typeof startStaging>>;
  before(async () => {
    s = await startStaging();
  });
  after(() => s?.close());
  const PITCH = join(import.meta.dirname, "../src/staging/pitch");
  const SLIDES = Array.from({ length: PITCH_SLIDE_COUNT }, (_, i) => `/slide-${i + 1}.png`);

  test("/pitch: 200 HTML deck with 7 HTML slides (text, not images), the PDF download and the MOCK disclosure", async () => {
    assert.equal(PITCH_SLIDE_COUNT, 7);
    const r = await s.fetch("/pitch");
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type") ?? "", /^text\/html/);
    assert.match(r.headers.get("content-security-policy") ?? "", /default-src 'none'; script-src 'self'; style-src 'self'/);
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    const html = await r.text();
    const slides = [...html.matchAll(/<section class="slide[^"]*" id="slide-(\d+)"/g)].map((m) => Number(m[1]));
    assert.deepEqual(slides, [1, 2, 3, 4, 5, 6, 7]);
    for (let i = 1; i <= PITCH_SLIDE_COUNT; i++) assert.match(html, new RegExp(`aria-label="${i} of 7: `), `slide ${i}`);
    assert.doesNotMatch(html, /<img src="\/slide-\d\.png"/, "the slides are HTML, not the PNG renders");
    assert.ok((html.match(/<svg\b/g) ?? []).length >= 4, "SVG diagrams");
    assert.match(html, /href="\/payg-pitch-deck\.pdf" download/);
    assert.match(html, /data-testid="disclosure"/);
    assert.match(html, /MOCK settlement/);
    assert.match(html, /Solana integration is planned, not started/);
    assert.match(html, /aria-live="polite"/);
    // CSP: one module script from self, nothing inline.
    assert.deepEqual(
      [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]),
      ['<script type="module" src="/pitch.js">'],
    );
    assert.match(html, /<link rel="stylesheet" href="\/pitch\.css" \/>/);
    assert.doesNotMatch(html, /<style\b|\sstyle\s*=|\son[a-z]+\s*=/i, "no inline style or handler");
    assert.doesNotMatch(html, /<iframe|<object|<embed/i);
    assert.doesNotMatch(html, /<form|<input|wallet-connect|\/mcp/i);
  });

  test("/pitch keeps the deck's facts and citations (same claims as the PDF)", async () => {
    const html = (await (await s.fetch("/pitch")).text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    for (const fact of [
      "Renting is a lifecycle, not a payment.",
      "Prototype, December 2026",
      "We have not surveyed the whole market.",
      "A second renter gets OCCUPIED before any payment is requested.",
      "6 providers, 2 composite.",
      "Runs with MOCK settlement only, not on TestNet.",
      "Failure and recovery demos run with MOCK settlement only.",
      "Reserve reserve Authorize pay Activate activate Use use Release release",
      "One single-provider rental has run this way.",
      "11 tools: 7 read, 4 lifecycle",
      "runs a MOCK-only port on Cloudflare Workers and Durable Objects: GET only, no agent endpoint.",
      "Algorand TestNet · real TestNet USDC",
      "2026-12-26 (PR #45)",
      "Algorand TestNet Transaction ID 5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ",
      "0.05 TestNet USDC , round 70587431",
      "1,032 automated tests passed , 0 failed, 1 skipped, in CI on main (commit 68dd6b9, 2027-01-01).",
      "Engineering evidence, not adoption.",
      "The six-provider demo campaign uses MOCK settlement.",
      "nothing on MainNet; no users, customers or revenue.",
      'McKinsey, "The agentic commerce opportunity", October 2025',
      'Gartner, "Top Predictions for IT Organizations and Users in 2026 and Beyond", press release, 21 October 2025',
      "Linux Foundation press release, 14 July 2026 (announced by Coinbase and Cloudflare, 23 September 2025)",
      "We have not sized this segment.",
      "not PAYG's addressable market",
      "Hypothesis · not traction",
      "AI agent platforms and service aggregators that need to coordinate time-bound resources across multiple providers.",
      "AI Engineer &amp; Quantitative Researcher with 10+ years of hands-on experience and a Ph.D. in Statistics",
      "Planned · not started",
      "No Solana code and no Devnet deployment exist yet.",
    ])
      assert.ok(html.includes(fact), fact);
    const raw = await (await s.fetch("/pitch")).text();
    assert.match(raw, /href="https:\/\/lora\.algokit\.io\/testnet\/transaction\/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ"/);
    assert.doesNotMatch(raw, /1,028/, "the old, unsupported test count is gone");
  });

  test("/pitch.js and /pitch.css: served from self with the security headers; the script makes no request", async () => {
    const js = await s.fetch("/pitch.js");
    assert.equal(js.status, 200);
    assert.equal(js.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.equal(js.headers.get("x-content-type-options"), "nosniff");
    const src = await js.text();
    assert.deepEqual(src, readFileSync(join(import.meta.dirname, "../src/staging/landing/pitch.js"), "utf8"));
    assert.doesNotMatch(src, /\b(fetch|XMLHttpRequest|WebSocket|EventSource|eval)\s*\(|\bimport\s*\(|innerHTML/);
    const css = await s.fetch("/pitch.css");
    assert.equal(css.status, 200);
    assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
    assert.doesNotMatch(await css.text(), /url\(|@import/, "no external or data: resources (img-src 'self')");
  });

  test("/payg-pitch-deck.pdf: the committed 7-page PDF as an attachment, with the security headers", async () => {
    const r = await s.fetch("/payg-pitch-deck.pdf");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "application/pdf");
    assert.equal(r.headers.get("content-disposition"), 'attachment; filename="payg-pitch-deck.pdf"');
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("access-control-allow-origin"), null);
    const body = Buffer.from(await r.arrayBuffer());
    assert.deepEqual(body, readFileSync(join(PITCH, "payg-pitch-deck.pdf")));
    assert.equal(body.subarray(0, 5).toString("latin1"), "%PDF-");
    assert.equal((body.toString("latin1").match(/\/Type\s*\/Page\b/g) ?? []).length, PITCH_SLIDE_COUNT, "7 pages");
    assert.ok(body.length < 1024 * 1024, `pdf ${body.length} bytes`);
  });

  test("slide images: 1280x720 PNGs, the committed bytes", async () => {
    for (const p of SLIDES) {
      const r = await s.fetch(p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get("content-type"), "image/png", p);
      const body = Buffer.from(await r.arrayBuffer());
      assert.deepEqual(body, readFileSync(join(PITCH, p.slice(1))), p);
      assert.deepEqual([body.readUInt32BE(16), body.readUInt32BE(20)], [1280, 720], p);
    }
  });

  test("preflight content checks: the built assets pass; a wrong slide size, a non-PDF or a short deck is refused", async () => {
    const outDir = privateTempDir("payg-pitch-assets-");
    const { assetsDir } = await buildStagingWorker({ outDir });
    assert.deepEqual(checkPublicAssets(assetsDir), []);
    const codes = () => checkPublicAssets(assetsDir).map((r) => `${r.code} ${r.detail}`);
    writeFileSync(join(assetsDir, "slide-3.png"), readFileSync(join(import.meta.dirname, "../src/staging/icons/favicon-32.png")));
    assert.ok(
      codes().some((c) => c.includes("slide-3.png: expected 1280x720")),
      String(codes()),
    );
    writeFileSync(join(assetsDir, "payg-pitch-deck.pdf"), "not a pdf");
    assert.ok(codes().some((c) => c.includes("payg-pitch-deck.pdf: not a PDF")));
    writeFileSync(join(assetsDir, "payg-pitch-deck.pdf"), "%PDF-1.4 /Type /Page");
    assert.ok(codes().some((c) => c.includes("expected 7 pages")));
    const pitch = readFileSync(join(assetsDir, "pitch.html"), "utf8");
    writeFileSync(join(assetsDir, "pitch.html"), pitch.replace("</body>", "<script>alert(1)</script></body>"));
    assert.ok(codes().some((c) => c.includes("pitch.html: script not loaded from self")));
    writeFileSync(join(assetsDir, "pitch.html"), pitch.replace('<section class="slide"', '<section style="color:red" class="slide"'));
    assert.ok(codes().some((c) => c.includes("pitch.html: inline style or event handler")));
    writeFileSync(join(assetsDir, "pitch.html"), pitch.replace(/<section class="slide" id="slide-7"[\s\S]*?<\/section>/, ""));
    assert.ok(codes().some((c) => c.includes("pitch.html: expected 7 slides")));
    writeFileSync(join(assetsDir, "pitch.js"), 'fetch("/api/state");');
    assert.ok(codes().some((c) => c.includes("pitch.js: makes a request or evaluates code")));
  });

  test("pitch routes keep every rule: GET only, Host and Origin 403, no other paths", async () => {
    for (const p of ["/pitch", "/pitch.js", "/pitch.css", "/payg-pitch-deck.pdf", "/slide-1.png", "/og-image.png", "/favicon-16.png"]) {
      const r = await s.fetch(p, { method: "POST", body: "{}" });
      assert.equal(r.status, 405, p);
      assert.equal(r.headers.get("allow"), "GET", p);
      await r.arrayBuffer();
      const o = await s.fetch(p, { headers: { origin: "https://evil.example" } });
      assert.equal(o.status, 403, p);
      assert.equal(((await o.json()) as any).code, "FORBIDDEN_ORIGIN", p);
    }
    const h = await s.mf.dispatchFetch("https://evil.example/pitch");
    assert.equal(h.status, 403);
    assert.equal(((await h.json()) as any).code, "FORBIDDEN_HOST");
    for (const p of ["/pitch/", "/pitch.html", "/pitch.ts", "/pitch.js.map", "/slide-0.png", "/slide-8.png", "/deck.html", "/mcp"]) {
      const r = await s.fetch(p);
      assert.equal(r.status, 404, p);
      await r.arrayBuffer();
    }
  });
});

describe("Task A: public read-only mode off (PAYG_PUBLIC_READONLY=0, the code default)", () => {
  let s: Awaited<ReturnType<typeof startStaging>>;
  before(async () => {
    s = await startStaging({ env: { PAYG_PUBLIC_READONLY: "0" } });
  });
  after(() => s?.close());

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

  test("unset behaves like 0 (default off); any other value is refused", () => {
    assert.equal(publicReadonlyOn({}), false);
    assert.equal(publicReadonlyOn({ PAYG_PUBLIC_READONLY: "0" }), false);
    assert.equal(publicReadonlyOn({ PAYG_PUBLIC_READONLY: "1" }), true);
    assert.throws(() => publicReadonlyOn({ PAYG_PUBLIC_READONLY: "true" }), /PAYG_PUBLIC_READONLY/);
  });
});
