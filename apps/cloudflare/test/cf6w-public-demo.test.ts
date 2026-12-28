// Task A: the PUBLIC read-only demo view of payg-staging (/demo/*, PAYG_PUBLIC_DEMO=1).
// docs/operations/cf6w-public-demo.md (owner runbook), docs/security/payg-staging-public-exposure.md.
// Local only: Miniflare (workerd) with the deploy config's layout, DO storage persisted to a private temp
// dir so the test can read every Durable Object's SQLite tables, random secrets, every outbound request
// recorded and refused. No wrangler, no Cloudflare account, no network, no deploy.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { privateTempDir } from "../../rental-server/test/helpers.ts";
import { buildStagingWorker } from "../src/build.ts";
import { checkConfig } from "../src/staging/preflight.ts";
import { buildPublicSnapshot, PUBLIC_ALIAS_RE, validPublicRoute } from "../src/staging/public-view.ts";
import { publicDemoOn, StagingConfigError } from "../src/staging/staging-env.ts";
import { STAGING, stagingWorkers, stagingWranglerConfig } from "../src/staging/staging-layout.ts";

const ORIGIN = STAGING.origin;
const OWNER = STAGING.accessAllowedEmails[0];
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const accessJwt = (email: string, exp = Math.floor(Date.now() / 1000) + 3600) =>
  `${b64({ alg: "RS256", kid: "test" })}.${b64({ email, exp, aud: ["test"] })}.${randomBytes(16).toString("base64url")}`;
const asOwner = (extra: Record<string, string> = {}) => ({
  "cf-access-jwt-assertion": accessJwt(OWNER),
  "cf-access-authenticated-user-email": OWNER,
  ...extra,
});

const built = buildStagingWorker({ outDir: privateTempDir("payg-public-build-") });

async function startStaging(o: { env?: Record<string, string> } = {}) {
  const { script, assetsDir } = await built;
  const outbound: string[] = [];
  const persist = privateTempDir("payg-public-persist-");
  const secrets = {
    INTROSPECT_MASTER: randomBytes(32).toString("base64url"),
    COMPOSITE_SEAL_SECRET: randomBytes(32).toString("base64url"),
  };
  const outboundService = (req: Request) => {
    outbound.push(req.url);
    return new Response("public demo test: outbound network refused", { status: 599 });
  };
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({ workers: stagingWorkers({ script, assetsDir, secrets, env: o.env, outboundService }) } as any),
    resourcePersistencePath: persist,
  } as any);
  await mf.ready;
  const fetch = (path: string, init: RequestInit = {}) => mf.dispatchFetch(`${ORIGIN}${path}`, init as any) as unknown as Promise<Response>;
  return { mf, outbound, fetch, persist, secretValues: Object.values(secrets), close: () => mf.dispose() };
}

const walk = (d: string): string[] =>
  existsSync(d)
    ? readdirSync(d).flatMap((f) => {
        const p = join(d, f);
        return statSync(p).isDirectory() ? walk(p) : [p];
      })
    : [];

/**
 * Every row of every table of every Durable Object (provider, composite, device, facilitator, demo
 * renter), read from a copy of the persisted SQLite files (database + WAL). Keyed by class/file/table.
 */
function dumpAllDurableObjects(persist: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const tmp = privateTempDir("payg-public-dump-");
  for (const f of walk(join(persist, "do")).filter((p) => p.endsWith(".sqlite"))) {
    const cls = basename(join(f, ".."));
    const copy = join(tmp, `${cls}-${basename(f)}`);
    copyFileSync(f, copy);
    if (existsSync(`${f}-wal`)) copyFileSync(`${f}-wal`, `${copy}-wal`);
    const db = new DatabaseSync(copy);
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[];
      for (const { name } of tables) {
        const stmt = db.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`);
        stmt.setReadBigInts(true);
        const rows = stmt.all() as Record<string, unknown>[];
        out[`${cls}/${basename(f)}/${name}`] = rows
          .map((r) =>
            JSON.stringify(r, (_k, v) =>
              v instanceof Uint8Array ? Buffer.from(v).toString("hex") : typeof v === "bigint" ? v.toString() : v,
            ),
          )
          .sort();
      }
    } finally {
      db.close();
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- units
describe("Task A: public view units (no Worker)", () => {
  test("PAYG_PUBLIC_DEMO: 1 on (only with the demo renter), unset/0 off, anything else refused", () => {
    assert.equal(publicDemoOn({}, true), false);
    assert.equal(publicDemoOn({ PAYG_PUBLIC_DEMO: "0" }, true), false);
    assert.equal(publicDemoOn({ PAYG_PUBLIC_DEMO: "1" }, true), true);
    assert.throws(() => publicDemoOn({ PAYG_PUBLIC_DEMO: "1" }, false), StagingConfigError);
    assert.throws(() => publicDemoOn({ PAYG_PUBLIC_DEMO: "yes" }, true), StagingConfigError);
  });

  test("preflight: PAYG_PUBLIC_DEMO must be 1/0 and needs PAYG_DEMO_DATA=1 in MOCK staging", () => {
    const cfg = () => structuredClone(stagingWranglerConfig()) as any;
    assert.deepEqual(checkConfig(cfg()), [], "the reviewed config (PAYG_PUBLIC_DEMO=1) passes");
    for (const mutate of [
      (c: any) => (c.vars.PAYG_PUBLIC_DEMO = "yes"),
      (c: any) => (c.vars.PAYG_DEMO_DATA = "0"),
      (c: any) => (c.vars.PAYG_PAYMENT_MODE = "live"),
    ]) {
      const c = cfg();
      mutate(c);
      assert.ok(
        checkConfig(c).some((x) => x.code === "CF6W_DEMO_DATA_NOT_MOCK"),
        JSON.stringify(checkConfig(c)),
      );
    }
  });

  test("snapshot: allow-listed fields only, internal ids replaced by aliases, txId aliases consistent", () => {
    const leak = [
      "rnt_INTERNAL_RENTAL_ID",
      "demo-campaign-20261227000000-1",
      "pay-demo-campaign",
      "MOCKTXINTERNAL0001",
      "PAYTOADDRESSXYZ",
      "renterKeyValue",
      "tokenValue",
      "https://explorer.example/tx",
      "/home/someone/.keys",
      "egpivo@gmail.com",
    ];
    const snap = buildPublicSnapshot({
      publishedAt: "2026-12-27T00:00:00.000Z",
      demo: { status: "done", startedAt: "2026-12-27T00:00:00.000Z", finishedAt: "2026-12-27T00:01:00.000Z" },
      rentals: [
        {
          alias: "demo-campaign-1",
          item: {
            rentalId: leak[0],
            requestId: leak[1],
            resourceId: "campaign-01",
            durationSec: 180,
            category: "active",
            state: "ACTIVE",
            reason: `free text ${leak[8]}`,
            renterKey: leak[5],
            payTo: leak[4],
            freshness: "LIVE",
            createdAt: "2026-12-27T00:00:01.000Z",
          },
          composition: {
            data: {
              rentalId: leak[0],
              refund: { status: "none", txId: leak[3] },
              root: {
                path: "",
                resourceId: "campaign-01",
                kind: "composite",
                token: leak[6],
                children: [{ path: "event", resourceId: "x", children: [] }],
              },
            },
          },
          payments: {
            data: {
              rentalId: leak[0],
              customer: [{ paymentId: leak[2], txId: leak[3], amount: "1000", state: "confirmed", header: leak[6], history: [] }],
              provider: {
                freshness: "LIVE",
                payments: [{ txId: leak[3], status: "confirmed", explorerUrl: leak[7], payTo: leak[4], evidenceSource: "mock" }],
              },
              refund: { status: null },
            },
          },
        },
        { alias: "not-an-alias", item: { rentalId: "rnt_2", category: "weird" }, composition: null, payments: null },
      ],
    });
    const text = JSON.stringify(snap);
    for (const v of leak) assert.ok(!text.includes(v), `leaked: ${v}`);
    assert.equal(snap.items[0].rentalId, "demo-campaign-1");
    assert.equal(snap.items[0].reason, "REDACTED");
    assert.equal(snap.items[1].rentalId, null, "an invalid alias is dropped, never the raw id");
    assert.equal(snap.items[1].category, "unknown");
    const pay = snap.details["demo-campaign-1"].payments.data;
    assert.equal(pay.customer[0].paymentId, "demo-campaign-1-payment");
    assert.equal(pay.customer[0].txId, "mock-tx-1");
    assert.equal(pay.provider.payments[0].txId, "mock-tx-1", "the customer's and the provider's row still match");
    assert.equal(pay.provider.payments[0].explorerUrl, null);
    assert.equal(snap.details["demo-campaign-1"].composition.data.root.children.length, 1);
  });

  test("public routes: aliases only, no cursor, bounded limit", () => {
    assert.ok(PUBLIC_ALIAS_RE.test("demo-released-2"));
    assert.equal(validPublicRoute({ kind: "composition", rentalId: "rnt_abc" }), null);
    assert.equal(validPublicRoute({ kind: "rentals", limit: 51 }), null);
    assert.equal(validPublicRoute({ kind: "rentals", category: "nope" }), null);
    assert.deepEqual(validPublicRoute({ kind: "rentals", cursor: "x" }), { kind: "rentals", category: undefined, limit: undefined });
  });
});

// ------------------------------------------------------------------------------------- in Miniflare
const PUBLIC_PAGES = ["/demo/", "/demo/index.html", "/demo/app.js", "/demo/present.js", "/demo/app.css"];
const PUBLIC_API = ["/demo/api/rentals", "/demo/api/rentals?category=active", "/demo/api/rentals?limit=2", "/demo/api/policy"];
const DENIED_UNDER_DEMO = [
  "/demo/mcp",
  "/demo/healthz",
  "/demo/api",
  "/demo/api/",
  "/demo/api/rentals/",
  "/demo/authorize",
  "/demo/token",
  "/demo/register",
  "/demo/login",
  "/demo/callback",
  "/demo/.well-known/oauth-authorization-server",
  "/demo/internal/introspect",
  "/demo/t/aaaaaaaaaaaaaaaaaaaaaaaaaa/p/venue-provider/resources",
  "/demo/p/venue-provider/rentals",
  "/demo/admin",
  "/demo/setup",
  "/demo/debug",
  "/demo/.dev.vars",
  "/demo/payg-staging.mjs",
  "/demo/api/rentals/demo-campaign-1/activate",
  "/demo/api/rentals/demo-campaign-1/release",
  "/demo/api/rentals/demo-campaign-1/payments/x",
];

describe("Task A: payg-staging public demo view in Miniflare", () => {
  let s: Awaited<ReturnType<typeof startStaging>>;
  const owner: { rentals: any[]; txIds: string[]; paymentIds: string[] } = { rentals: [], txIds: [], paymentIds: [] };
  let aliases: string[] = [];

  before(async () => {
    // A long reconcile interval (test env only) keeps the composites' reconcilers from writing during the
    // no-mutation window, so the measurement sees requests, not background work.
    s = await startStaging({ env: { RECONCILE_INTERVAL_MS: "600000" } });
    // Owner side (Access): seed the demo renter; the alarm publishes the public snapshot when done.
    const started = Date.now();
    for (;;) {
      const body = (await (await s.fetch("/api/rentals", { headers: asOwner() })).json()) as any;
      if (body.data?.demo?.status === "done") {
        owner.rentals = body.data.items;
        break;
      }
      assert.ok(Date.now() - started < 100_000, `still seeding: ${JSON.stringify(body)}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    for (const x of owner.rentals) {
      const p = (await (await s.fetch(`/api/rentals/${x.rentalId}/payments`, { headers: asOwner() })).json()) as any;
      for (const c of p.data.customer) {
        owner.paymentIds.push(c.paymentId);
        owner.txIds.push(c.txId);
      }
      for (const q of p.data.provider.payments) owner.txIds.push(q.txId);
    }
  });
  after(() => s?.close());

  const pub = async (p: string, init: RequestInit = {}) => {
    const r = await s.fetch(p, init);
    const text = await r.text();
    return {
      r,
      text,
      body: (() => {
        try {
          return JSON.parse(text);
        } catch {
          return null;
        }
      })() as any,
    };
  };

  test("the published list: three MOCK rentals under public aliases, no Access headers needed", async () => {
    const { r, body } = await pub("/demo/api/rentals");
    assert.equal(r.status, 200);
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.mode, "MOCK");
    assert.equal(body.data.demo.status, "done");
    assert.match(body.data.demo.publishedAt, /^\d{4}-/);
    assert.match(body.data.demo.note, /Public read-only MOCK demo/);
    assert.equal(body.data.nextCursor, null);
    aliases = body.data.items.map((x: any) => x.rentalId);
    assert.deepEqual([...aliases].sort(), ["demo-campaign-1", "demo-cancelled-1", "demo-released-1"]);
    assert.deepEqual(body.data.items.map((x: any) => x.resourceId).sort(), ["ad-slot-01", "campaign-01", "room-01"]);
    assert.equal(r.headers.get("cache-control"), "public, max-age=30");
    assert.equal(r.headers.get("access-control-allow-origin"), null);
    assert.match(r.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.equal(r.headers.get("x-robots-tag"), "noindex, nofollow");
  });

  test("the five dashboard files under /demo/ (relative asset and API paths), security headers kept", async () => {
    for (const p of PUBLIC_PAGES) {
      const { r, text } = await pub(p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get("x-frame-options"), "DENY", p);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff", p);
      assert.equal(r.headers.get("cross-origin-resource-policy"), "same-origin", p);
      assert.equal(r.headers.get("access-control-allow-origin"), null, p);
      assert.equal(r.headers.get("cache-control"), "public, max-age=300", p);
      if (p === "/demo/") assert.match(text, /src="app\.js"/);
      if (p === "/demo/app.js") assert.ok(text.includes('getJSON("api/rentals"') && text.includes('from "./present.js"'));
    }
    const redirect = await s.fetch("/demo", { redirect: "manual" });
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get("location"), "/demo/");
  });

  test("composition and payments by alias: same shape as the owner view, ids replaced", async () => {
    const c = await pub("/demo/api/rentals/demo-campaign-1/composition");
    assert.equal(c.body.ok, true, c.text);
    assert.equal(c.body.data.rentalId, "demo-campaign-1");
    assert.equal(c.body.data.root.kind, "composite");
    assert.equal(c.body.data.summary.leaves, 4);
    const p = await pub("/demo/api/rentals/demo-campaign-1/payments");
    assert.equal(p.body.ok, true, p.text);
    const cust = p.body.data.customer[0];
    assert.equal(cust.paymentId, "demo-campaign-1-payment");
    assert.match(cust.txId, /^mock-tx-\d+$/);
    assert.equal(cust.settlement, "mock");
    const prov = p.body.data.provider.payments.find((q: any) => q.txId === cust.txId);
    assert.ok(prov, "the provider's row matches the customer's by alias");
    assert.equal(prov.explorerUrl, null);
    const none = await pub("/demo/api/rentals/demo-cancelled-1/payments");
    assert.deepEqual(none.body.data.customer, []);
    const policy = await pub("/demo/api/policy");
    assert.equal(policy.body.data.paymentsAllowed, false);
    assert.equal(policy.body.data.capability, "readonly");
  });

  test("no internal id, secret, credential, address or path in any public answer", async () => {
    const paths = [...PUBLIC_PAGES, ...PUBLIC_API, ...DENIED_UNDER_DEMO];
    for (const a of aliases) paths.push(`/demo/api/rentals/${a}/composition`, `/demo/api/rentals/${a}/payments`);
    const forbidden = [
      ...owner.rentals.map((x) => x.rentalId),
      ...owner.rentals.map((x) => x.requestId),
      ...owner.paymentIds,
      ...owner.txIds,
      ...s.secretValues,
      OWNER,
    ].filter((v) => typeof v === "string" && v.length > 0);
    assert.ok(forbidden.length >= 10, "the owner view yielded ids to look for");
    for (const p of paths) {
      const { text } = await pub(p);
      if (p.endsWith(".js") || p.endsWith(".css") || p.endsWith("/") || p.endsWith(".html")) continue; // static files
      for (const v of forbidden) assert.ok(!text.includes(v), `${p} leaks an internal value`);
      assert.ok(
        !/renterKey|accessToken|"header"|enc:v1:|PAYMENT-SIGNATURE|key_b64|payTo|payer|mnemonic|\/home\/|\/tmp\/|file:\/\//i.test(text),
        p,
      );
    }
  });

  test("forged Access headers on a public path change nothing: still the public snapshot", async () => {
    const { body } = await pub("/demo/api/rentals", { headers: asOwner() });
    assert.deepEqual(body.data.items.map((x: any) => x.rentalId).sort(), [...aliases].sort());
    const raw = owner.rentals[0].rentalId;
    const r = await pub(`/demo/api/rentals/${raw}/composition`, { headers: asOwner() });
    assert.equal(r.r.status, 404, "a raw rental id is not a public route");
  });

  test("every non-GET method on every public path: 405 (HEAD and OPTIONS included, so no CORS preflight)", async () => {
    for (const p of [...PUBLIC_PAGES, ...PUBLIC_API, "/demo/api/rentals/demo-campaign-1/payments", "/demo/mcp"])
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
        const r = await s.fetch(p, { method, ...(["POST", "PUT", "PATCH"].includes(method) ? { body: "{}" } : {}) });
        assert.equal(r.status, 405, `${method} ${p}`);
        assert.equal(r.headers.get("allow"), "GET");
        assert.equal(r.headers.get("access-control-allow-origin"), null);
        await r.arrayBuffer();
      }
  });

  test("MCP, payment, signing, provider admin, setup, debug and internal routes: 404 under /demo, 403 elsewhere", async () => {
    for (const p of DENIED_UNDER_DEMO) {
      const { r, body } = await pub(p);
      assert.equal(r.status, 404, p);
      assert.equal(body.code, "NOT_FOUND", p);
    }
    for (const p of [
      "/demo/api/rentals?cursor=x",
      "/demo/api/rentals?limit=0",
      "/demo/api/rentals?limit=abc",
      "/demo/api/rentals?category=nope",
      "/demo/api/rentals?x=1",
      "/demo/api/policy?x=1",
      "/demo/api/rentals/demo-campaign-1/payments?all=1",
    ]) {
      const { r } = await pub(p);
      assert.equal(r.status, 400, p);
    }
    // Everything outside /demo still requires the Access identity (and Access itself in front of it).
    for (const p of [
      "/",
      "/app.js",
      "/api/rentals",
      "/api/policy",
      "/healthz",
      "/mcp",
      "/authorize",
      "/t/x/p/venue-provider/resources",
      "/internal/introspect",
    ]) {
      const { r, body } = await pub(p);
      assert.equal(r.status, 403, p);
      assert.equal(body.code, "ACCESS_REQUIRED", p);
    }
  });

  test("cross-origin requests: 403, and no CORS header is ever sent", async () => {
    const { r, body } = await pub("/demo/api/rentals", { headers: { origin: "https://evil.example" } });
    assert.equal(r.status, 403);
    assert.equal(body.code, "FORBIDDEN_ORIGIN");
    assert.equal(r.headers.get("access-control-allow-origin"), null);
    const same = await pub("/demo/api/policy", { headers: { origin: ORIGIN } });
    assert.equal(same.r.status, 200);
    const host = await s.mf.dispatchFetch("https://evil.example/demo/api/rentals");
    assert.equal(host.status, 403);
    await host.arrayBuffer();
  });

  test("public requests never mutate: every Durable Object table is byte-identical before and after", async () => {
    // Quiet baseline: nothing changes on its own over the window (no reconciler work pending).
    await new Promise((r) => setTimeout(r, 1500));
    const before0 = dumpAllDurableObjects(s.persist);
    await new Promise((r) => setTimeout(r, 1500));
    const before = dumpAllDurableObjects(s.persist);
    assert.deepEqual(before, before0, "baseline is stable without requests");
    assert.ok(
      Object.keys(before).some((k) => k.includes("ProviderDO")),
      "provider tables are measured",
    );
    assert.ok(
      Object.keys(before).some((k) => k.endsWith("/demo_public")),
      "the public snapshot table is measured",
    );

    // Everything a public client can send: allowed reads (uncached variants included), denied paths,
    // bad queries, every write method, forged Access headers.
    const variants = ["", "?category=ended", "?category=pending", "?category=refund", "?limit=1", "?limit=3&category=active"];
    for (const v of variants) await pub(`/demo/api/rentals${v}`);
    for (const a of aliases) for (const k of ["composition", "payments"]) await pub(`/demo/api/rentals/${a}/${k}`);
    for (const p of [...PUBLIC_PAGES, ...PUBLIC_API, ...DENIED_UNDER_DEMO]) {
      await pub(p);
      await pub(p, { headers: asOwner() });
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) await pub(p, { method, body: "{}" });
    }
    await new Promise((r) => setTimeout(r, 500));
    const afterPublic = dumpAllDurableObjects(s.persist);
    assert.deepEqual(afterPublic, before, "a public request changed Durable Object state");

    // Control: the measurement does see a write. An owner read goes through the providers, which
    // record last_activity_at.
    await pub("/api/rentals", { headers: asOwner() });
    await new Promise((r) => setTimeout(r, 500));
    assert.notDeepEqual(dumpAllDurableObjects(s.persist), before, "control: an owner read is visible to the measurement");
    assert.deepEqual(s.outbound, [], "no outbound request escaped");
  });

  test("bounded: per-IP request budget per isolate (429 + Retry-After), then other clients unaffected", async () => {
    const ip = { "cf-connecting-ip": "198.51.100.7" };
    let limited: Response | null = null;
    for (let i = 0; i < 301 && !limited; i++) {
      const r = await s.fetch("/demo/api/policy", { headers: ip });
      if (r.status === 429) limited = r;
      else await r.arrayBuffer();
    }
    assert.ok(limited, "the 301st request in a minute is refused");
    assert.equal(((await limited.json()) as any).code, "RATE_LIMITED");
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
    const other = await s.fetch("/demo/api/policy", { headers: { "cf-connecting-ip": "198.51.100.8" } });
    assert.equal(other.status, 200);
    await other.arrayBuffer();
  });
});

describe("Task A: public reads on a fresh instance never seed the demo renter", () => {
  test("not_published answer; the demo renter's state table stays empty; no provider DO is created", async () => {
    const s = await startStaging();
    try {
      for (const p of [...PUBLIC_PAGES, ...PUBLIC_API, "/demo/api/rentals/demo-campaign-1/composition"]) {
        const r = await s.fetch(p);
        if (p === "/demo/api/rentals") {
          const body = (await r.json()) as any;
          assert.equal(body.ok, true);
          assert.equal(body.data.demo.status, "not_published");
          assert.deepEqual(body.data.items, []);
        } else await r.arrayBuffer();
      }
      await new Promise((r) => setTimeout(r, 1000));
      const dump = dumpAllDurableObjects(s.persist);
      const state = Object.entries(dump).filter(([k]) => k.endsWith("/demo_renter") || k.endsWith("/demo_public"));
      assert.ok(state.length > 0, "the demo renter's (empty) tables exist");
      for (const [k, rows] of state) assert.deepEqual(rows, [], `${k} has no row`);
      assert.ok(
        !Object.keys(dump).some((k) => /ProviderDO|CompositeDO|DeviceDO|MockFacilitatorDO/.test(k) && !k.includes("metadata.sqlite")),
        JSON.stringify(Object.keys(dump)),
      );
      assert.deepEqual(s.outbound, []);
    } finally {
      await s.close();
    }
  });
});

describe("Task A: PAYG_PUBLIC_DEMO off or misconfigured", () => {
  test("PAYG_PUBLIC_DEMO=0: every /demo path is 404, with or without Access headers", async () => {
    const s = await startStaging({ env: { PAYG_PUBLIC_DEMO: "0" } });
    try {
      for (const p of ["/demo", "/demo/", "/demo/api/rentals", "/demo/api/policy"])
        for (const headers of [{}, asOwner()]) {
          const r = await s.fetch(p, { headers });
          assert.equal(r.status, 404, p);
          await r.arrayBuffer();
        }
    } finally {
      await s.close();
    }
  });

  test("PAYG_PUBLIC_DEMO=1 with the demo renter off: 503 STAGING_CONFIG_INVALID on every route", async () => {
    const s = await startStaging({ env: { PAYG_DEMO_DATA: "0" } });
    try {
      for (const p of ["/demo/", "/demo/api/rentals", "/"]) {
        const r = await s.fetch(p, { headers: asOwner() });
        assert.equal(r.status, 503, p);
        assert.equal(((await r.json()) as any).error, "STAGING_CONFIG_INVALID");
      }
    } finally {
      await s.close();
    }
  });
});
