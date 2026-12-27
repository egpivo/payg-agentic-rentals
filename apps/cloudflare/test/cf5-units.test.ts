// Task 015 CF-5: the dashboard's session cookie helpers, its wrangler file and what goes into the
// deployable payg-dashboard bundle (design §2.1 bindings table, §2.2, §3.2; D-10(a)). Node only, no Worker.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { privateTempDir } from "../../rental-server/test/helpers.ts";
import {
  type BuiltScript,
  buildDashboardWorker,
  DASHBOARD_ASSET_FILES,
  DASHBOARD_PUBLIC_DIR,
  DASHBOARD_SCRIPTS,
  MCP_SCRIPTS,
  REPO_ROOT,
  SCRIPTS,
} from "../src/build.ts";
import { DASHBOARD_ROLE } from "../src/dashboard/dashboard-layout.ts";
import {
  DASHBOARD_WRANGLER_DIR,
  DASHBOARD_WRANGLER_NAMES,
  dashboardWranglerFile,
  renderDashboardWranglerToml,
} from "../src/dashboard/dashboard-wrangler.ts";
import {
  cookieValue,
  DashboardConfigError,
  newLogin,
  openLogin,
  openSession,
  requireSessionSecret,
  sealLogin,
  sealSession,
} from "../src/dashboard/session.ts";
import { tenantOf } from "../src/identity.ts";

const T = tenantOf("https://stub-idp.payg.test/", "alice");
const S = randomBytes(32).toString("base64url");
const NOW = 1_900_000_000;

describe("Task 015 CF-5: session cookie (HMAC, expiry, kind separation)", () => {
  test("round trip; another secret, a modified body or MAC, an expired cookie: no session", () => {
    const c = sealSession(S, { tenant: T, profile: "demo", exp: NOW + 60 });
    assert.deepEqual(openSession(S, c, NOW), { tenant: T, profile: "demo", exp: NOW + 60 });
    assert.equal(openSession(randomBytes(32).toString("base64url"), c, NOW), null);
    assert.equal(openSession(S, c, NOW + 60), null, "expired at exp");
    const [v, body, mac] = c.split(".");
    const other = Buffer.from(JSON.stringify({ t: T, p: "readonly", exp: NOW + 60 })).toString("base64url");
    assert.equal(openSession(S, `${v}.${other}.${mac}`, NOW), null);
    assert.equal(openSession(S, `${v}.${body}.${mac.slice(0, -2)}AA`, NOW), null);
    assert.equal(openSession(S, `v2.${body}.${mac}`, NOW), null);
    assert.equal(openSession(S, null, NOW), null);
    assert.equal(openSession(S, "", NOW), null);
  });

  test("a login cookie is never a session cookie (separate HKDF keys) and vice versa", () => {
    const l = newLogin(NOW);
    const lc = sealLogin(S, l);
    assert.deepEqual(openLogin(S, lc, NOW), { state: l.state, verifier: l.verifier, exp: l.exp });
    assert.equal(openSession(S, lc, NOW), null);
    assert.equal(openLogin(S, sealSession(S, { tenant: T, profile: "demo", exp: NOW + 60 }), NOW), null);
    assert.equal(openLogin(S, lc, NOW + 601), null, "10-minute sign-in window");
  });

  test("an invalid tenant or profile in a correctly signed cookie is refused", () => {
    assert.equal(openSession(S, sealSession(S, { tenant: "not-a-tenant", profile: "demo", exp: NOW + 60 }), NOW), null);
    assert.equal(openSession(S, sealSession(S, { tenant: T, profile: "admin" as never, exp: NOW + 60 }), NOW), null);
  });

  test("PKCE: S256 challenge of a 43-character verifier; state and verifier are random", () => {
    const a = newLogin(NOW);
    const b = newLogin(NOW);
    assert.match(a.verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.match(a.challenge, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(a.verifier, b.verifier);
    assert.notEqual(a.state, b.state);
  });

  test("missing or short DASHBOARD_SESSION_SECRET is refused; cookie parsing", () => {
    for (const v of [undefined, "", "short", 42]) assert.throws(() => requireSessionSecret(v), DashboardConfigError);
    assert.throws(() => sealSession("short", { tenant: T, profile: "demo", exp: NOW }), DashboardConfigError);
    assert.equal(cookieValue("a=1; __Host-payg_session=xyz; b=2", "__Host-payg_session"), "xyz");
    assert.equal(cookieValue("x__Host-payg_session=xyz", "__Host-payg_session"), null);
    assert.equal(cookieValue(null, "a"), null);
  });
});

describe("Task 015 CF-5: wrangler file for payg-dashboard", () => {
  test("one file in wrangler/dashboard/, nothing else", () => {
    assert.deepEqual(
      readdirSync(DASHBOARD_WRANGLER_DIR)
        .filter((f) => f.endsWith(".toml"))
        .sort(),
      DASHBOARD_WRANGLER_NAMES.map((n) => `${n}.toml`),
    );
  });
  for (const name of DASHBOARD_WRANGLER_NAMES) {
    test(`${name}.toml is the rendered layout; no account, route, public URL, secret value or remote binding`, () => {
      assert.ok(existsSync(dashboardWranglerFile(name)));
      const text = readFileSync(dashboardWranglerFile(name), "utf8");
      assert.equal(text, renderDashboardWranglerToml(name), "regenerate with: node --import tsx apps/cloudflare/src/generate.ts --write");
      const body = text
        .split("\n")
        .filter((l) => !l.startsWith("#"))
        .join("\n");
      assert.ok(!/^\s*(account_id|route|routes|custom_domain|zone_id|zone_name)\s*=/m.test(body));
      assert.ok(/^workers_dev = false$/m.test(body) && /^preview_urls = false$/m.test(body));
      assert.ok(/^run_worker_first = true$/m.test(body), "static files only through the Worker");
      assert.ok(!/^\[vars\]/m.test(body), "no var values in the file");
      assert.ok(!/DASHBOARD_SESSION_SECRET\s*=/.test(body));
      assert.ok(!/remote\s*=\s*true/.test(body), "no remote bindings");
      assert.ok(!/\[\[(d1_databases|r2_buckets|kv_namespaces|durable_objects\.bindings)\]\]/.test(body), "no storage binding");
      assert.match(body, /service = "payg-mcp"\nentrypoint = "DashboardApi"/);
    });
  }
  test("the layout table: no DO, one RPC binding to DashboardApi, Static Assets", () => {
    assert.deepEqual(DASHBOARD_ROLE.durableObjects, {});
    assert.deepEqual(Object.keys(DASHBOARD_ROLE.serviceBindings), ["MCP"]);
    assert.deepEqual(DASHBOARD_ROLE.serviceBindings.MCP, { name: "payg-mcp", entrypoint: "DashboardApi" });
  });
});

const built: { scripts: Record<string, BuiltScript>; assetsDir: string } = await buildDashboardWorker({
  outDir: privateTempDir("payg-cf5-scan-"),
});
const testBuilt = await buildDashboardWorker({ outDir: privateTempDir("payg-cf5-scan-t-"), testBuild: true });

describe("Task 015 CF-5: payg-dashboard bundle scan (non-test build)", () => {
  test("a separate script: not a role script, not part of payg-mcp", () => {
    assert.deepEqual(Object.keys(built.scripts), Object.keys(DASHBOARD_SCRIPTS));
    for (const n of Object.keys(DASHBOARD_SCRIPTS)) assert.ok(!(n in SCRIPTS) && !(n in MCP_SCRIPTS));
  });

  test("no payment, MCP runtime, storage or Node dashboard module; no socket/HTTP/sqlite builtin", () => {
    const d = built.scripts["payg-dashboard"];
    for (const input of d.inputs) {
      assert.ok(!input.startsWith("apps/rental-mcp/"), `payg-dashboard bundles ${input}`);
      assert.ok(
        !/apps\/cloudflare\/src\/mcp\/(renter-do|session-do|dashboard-api|mcp-worker|do-protected-file|payments-mock)\.ts$/.test(input),
        input,
      );
      assert.ok(!/apps\/(rental-server|composite-provider|device-sim|e2e)\//.test(input), input);
      assert.ok(!/\/test\//.test(input), input);
    }
    for (const e of d.externals)
      assert.ok(
        !/^(node:)?(sqlite|net|http|https|http2|tls|dgram|child_process|cluster|worker_threads|fs)$|^cloudflare:sockets$/.test(e),
        e,
      );
    const text = readFileSync(d.path, "utf8");
    assert.ok(!/PaymentCoordinator|GuardedSigner|class \w+DO\b|DurableObject/.test(text), "no payment core, no DO");
    assert.ok(!/algonode|algoexplorer|testnet-api\.|https?:\/\/127\.0\.0\.1/.test(text), "no settlement or loopback URL");
    assert.ok(!text.includes("__test/egress"), "no test-only egress probe");
  });

  test("the test build does carry the egress probe (so the scan above is meaningful)", () => {
    assert.ok(readFileSync(testBuilt.scripts["payg-dashboard"].path, "utf8").includes("__test/egress"));
  });

  test("Static Assets: exactly the unchanged Node dashboard files", () => {
    assert.deepEqual(readdirSync(built.assetsDir).sort(), [...DASHBOARD_ASSET_FILES].sort());
    for (const f of DASHBOARD_ASSET_FILES)
      assert.deepEqual(readFileSync(join(built.assetsDir, f)), readFileSync(join(DASHBOARD_PUBLIC_DIR, f)), f);
  });

  test("CF-5 Workers sources: no process.env, no module-scope randomness, no payment import, no socket module", () => {
    const dir = join(REPO_ROOT, "apps/cloudflare/src/dashboard");
    const files = [...readdirSync(dir).map((f) => join(dir, f)), join(REPO_ROOT, "apps/cloudflare/src/mcp/dashboard-api.ts")];
    for (const p of files.filter((x) => x.endsWith(".ts") && statSync(x).isFile())) {
      const src = readFileSync(p, "utf8");
      if (!/(build-local|dashboard-wrangler|dashboard-layout)\.ts$/.test(p))
        assert.ok(!/process\.(env|argv)/.test(src), `${p} reads process`);
      assert.ok(!/payments\//.test(src.replace(/^\/\/.*$/gm, "")), `${p} imports a payment module`);
      assert.ok(!/from\s+["'](cloudflare:sockets|node:net|node:http|node:https)["']/.test(src), `${p} imports a socket/HTTP module`);
      assert.ok(!/new\s+(PaymentCoordinator|GuardedSigner)\s*\(/.test(src), p);
      for (const line of src.split("\n").filter((l) => /^\S/.test(l)))
        assert.ok(
          !/randomBytes\(|randomUUID\(|Math\.random\(|getRandomValues\(|setTimeout\(|setInterval\(/.test(line),
          `${p}: module-scope ${line}`,
        );
    }
  });
});
