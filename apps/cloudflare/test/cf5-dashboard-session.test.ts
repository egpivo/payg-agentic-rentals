// Task 015 CF-5: payg-dashboard sign-in and session (design §3.2 "Dashboard session", §2.2 last row;
// D-10(a)). Local Miniflare only, MOCK only, stub IdP only, no listening socket.
//   browser -> payg-dashboard /login -> payg-mcp /authorize (authorization code + PKCE, dashboard:read)
//   -> stub IdP -> payg-mcp /callback -> payg-dashboard /callback (code redeemed by payg-mcp over the
//   MCP binding; signed HttpOnly Secure SameSite=Strict session cookie: tenant + selected profile)
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import topo from "../../../config/demo/d2-topology.json" with { type: "json" };
import { RENTAL_CATEGORIES } from "../../rental-mcp/src/read-tools.ts";
import { openSession, SESSION_COOKIE, sealSession } from "../src/dashboard/session.ts";
import { type Cf4, connect, TestOAuthProvider, tenantFor } from "./fixtures/cf4-harness.ts";
import { type Cf5, DASH, DashBrowser, MCP, startCf5 } from "./fixtures/cf5-harness.ts";

const cust = topo.customer;
let cf: Cf5;
before(async () => {
  cf = await startCf5();
});
after(async () => {
  await cf?.close();
});

const asCf4 = () => cf as unknown as Cf4;
const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  cf.fetch(`${DASH}${path}`, { method, headers, redirect: "manual" });

describe("Task 015 CF-5: dashboard sign-in (authorization code + PKCE against payg-mcp, dashboard:read)", () => {
  test("/login redirects to the SAME authorization server with S256 PKCE, scope dashboard:read and a signed Lax login cookie", async () => {
    const b = new DashBrowser(cf);
    const r = await b.go(`${DASH}/login`);
    assert.equal(r.status, 302);
    const to = new URL(r.headers.get("location") ?? "");
    assert.equal(`${to.origin}${to.pathname}`, `${MCP}/authorize`);
    assert.equal(to.searchParams.get("response_type"), "code");
    assert.equal(to.searchParams.get("scope"), "dashboard:read");
    assert.equal(to.searchParams.get("code_challenge_method"), "S256");
    assert.match(to.searchParams.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/);
    assert.equal(to.searchParams.get("redirect_uri"), `${DASH}/callback`);
    assert.ok(to.searchParams.get("state"));
    const login = b.jar.get("__Host-payg_login");
    assert.ok(login, "login transaction cookie");
    assert.match(login.attrs, /Path=\//);
    assert.match(login.attrs, /HttpOnly/);
    assert.match(login.attrs, /Secure/);
    assert.match(login.attrs, /SameSite=Lax/);
    assert.ok(!login.value.includes(to.searchParams.get("code_challenge")!), "the cookie is not the challenge");
  });

  test("the dashboard client gets its own consent page (no profile choice) and a session cookie; the token never reaches the browser", async () => {
    const b = new DashBrowser(cf);
    const r = await b.signIn("alice");
    assert.match(r.consentHtml, /Sign in to the PAYG dashboard/);
    assert.ok(!/name="profile" value="demo"/.test(r.consentHtml), "no rental scope offered to the dashboard");
    assert.equal(`${r.finalUrl.origin}${r.finalUrl.pathname}`, `${DASH}/callback`);
    assert.equal(r.final.status, 200);
    const page = await r.final.text();
    assert.match(page, /http-equiv="refresh" content="0;url=\/"/, "same-site refresh, not a cross-site 302");
    const s = b.jar.get(SESSION_COOKIE);
    assert.ok(s, "session cookie");
    for (const a of [/Path=\//, /HttpOnly/, /Secure/, /SameSite=Strict/, /Max-Age=3600/]) assert.match(s.attrs, a);
    assert.ok(!/Domain=/i.test(s.attrs), "host-only (__Host- prefix)");
    assert.equal(b.jar.get("__Host-payg_login"), undefined, "login cookie cleared");
    for (const c of b.setCookies) assert.ok(!/access_token|Bearer/i.test(c));
    assert.ok(!/access_token|refresh_token/.test(page));
    // The cookie names the tenant from iss/sub and the default profile; nothing else.
    const body = JSON.parse(Buffer.from(s.value.split(".")[1], "base64url").toString("utf8"));
    assert.deepEqual(Object.keys(body).sort(), ["exp", "p", "t"]);
    assert.equal(body.t, tenantFor("alice"));
    assert.equal(body.p, "demo");
  });

  test("deny at the consent page: no session", async () => {
    const b = new DashBrowser(cf);
    const r = await b.signIn("alice", "deny");
    assert.equal(r.final.status, 403);
    assert.equal(b.session(), null);
  });

  test("callback without the login cookie, with a wrong state, or replayed: refused, no session", async () => {
    const b = new DashBrowser(cf);
    const start = await b.go(`${DASH}/login`);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    assert.equal((await get(`/callback?code=x&state=${state}`)).status, 403, "no login cookie");
    assert.equal((await b.go(`${DASH}/callback?code=x&state=not-the-state`)).status, 403, "state mismatch");
    assert.equal(b.session(), null);
    // A complete sign-in, then the same callback URL again: the code is single use and the login cookie is gone.
    const ok = new DashBrowser(cf);
    const r = await ok.signIn("carol");
    assert.equal(r.final.status, 200);
    const replay = await cf.fetch(r.finalUrl.toString(), { redirect: "manual" });
    assert.equal(replay.status, 403);
  });

  test("a stolen authorization code without the PKCE verifier is useless (redeemed only with the login cookie's verifier)", async () => {
    // Attacker's browser: own login cookie (own verifier), victim's code.
    const victim = new DashBrowser(cf);
    const vStart = await victim.go(`${DASH}/login`);
    const attacker = new DashBrowser(cf);
    const aStart = await attacker.go(`${DASH}/login`);
    const aState = new URL(aStart.headers.get("location")!).searchParams.get("state")!;
    // Victim completes the authorization server part; the attacker intercepts the redirect with the code.
    const page = await victim.go(vStart.headers.get("location")!);
    const html = await page.text();
    const handle = /name="handle" value="([^"]+)"/.exec(html)![1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
    const post = await victim.go(`${MCP}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: MCP },
      body: new URLSearchParams({ handle, profile: "dashboard", decision: "approve" }).toString(),
    });
    const idp = new URL(post.headers.get("location")!);
    idp.searchParams.set("user", "alice");
    const cb = await victim.go((await victim.go(idp.toString())).headers.get("location")!);
    const code = new URL(cb.headers.get("location")!).searchParams.get("code")!;
    const r = await attacker.go(`${DASH}/callback?code=${encodeURIComponent(code)}&state=${aState}`);
    assert.equal(r.status, 403);
    assert.equal(attacker.session(), null);
  });

  test("an MCP client cannot obtain dashboard:read; the metadata does not advertise it", async () => {
    const as = (await (await cf.fetch(`${MCP}/.well-known/oauth-authorization-server`)).json()) as any;
    assert.ok(!as.scopes_supported.includes("dashboard:read"));
    const q = new TestOAuthProvider();
    const s = await connect(asCf4(), "carol", "demo", q);
    assert.deepEqual(q.saved?.scope?.split(" ").sort(), ["rentals:read", "rentals:reserve"]);
    await s.close();
    // Even when a registered client asks for it explicitly, the grant has rental scopes only.
    const q2 = new TestOAuthProvider();
    Object.defineProperty(q2, "clientMetadata", {
      get: () => ({ ...new TestOAuthProvider().clientMetadata, scope: "rentals:read dashboard:read" }),
    });
    const s2 = await connect(asCf4(), "carol", "readonly", q2);
    assert.ok(!(q2.saved?.scope ?? "").includes("dashboard:read"), q2.saved?.scope);
    await s2.close();
  });
});

describe("Task 015 CF-5: dashboard:read stays first party", () => {
  test("a registered MCP client's consent posted as the dashboard's (profile=dashboard) is refused: no grant", async () => {
    const q = new TestOAuthProvider();
    const t = new StreamableHTTPClientTransport(new URL(`${MCP}/mcp`), { authProvider: q, fetch: cf.fetch as any });
    await assert.rejects(new Client({ name: "x", version: "0" }).connect(t)); // DCR, then 401: the authorization URL
    const authUrl = q.authUrl;
    assert.ok(authUrl, "authorization URL from the MCP client");
    const b = new DashBrowser(cf);
    const page = await b.go(authUrl.toString());
    const html = await page.text();
    assert.match(html, /name="profile" value="demo"/, "the MCP client's consent page offers profiles, not the dashboard");
    const handle = /name="handle" value="([^"]+)"/.exec(html)![1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
    const post = await b.go(`${MCP}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: MCP },
      body: new URLSearchParams({ handle, profile: "dashboard", decision: "approve" }).toString(),
    });
    assert.equal(post.status, 400);
    assert.equal(post.headers.get("location"), null);
  });
});

describe("Task 015 CF-5: session cookie and GET-only API (security rules of the Node dashboard)", () => {
  let alice = "";
  let bob = "";
  let rentalId = "";
  test("setup: alice reserves through the MCP (demo); bob signs in with no renter yet", async () => {
    const m = await connect(asCf4(), "alice", "demo");
    const r = await m.call("reserve_resource", { requestId: "cf5-sess-0001", resourceId: cust.resourceId, durationSec: cust.durationSec });
    assert.equal(r.ok, true, JSON.stringify(r));
    rentalId = r.data.rentalId;
    await m.close();
    const a = new DashBrowser(cf);
    await a.signIn("alice");
    alice = a.session()!;
    const b = new DashBrowser(cf);
    await b.signIn("bob");
    bob = b.session()!;
    assert.ok(alice && bob);
  });

  const withSession = (c: string, extra: Record<string, string> = {}) => ({ cookie: `${SESSION_COOKIE}=${c}`, ...extra });

  test("API == the renter's own read model; another principal sees none of it", async () => {
    const mine = (await (await get("/api/rentals", withSession(alice))).json()) as any;
    assert.equal(mine.ok, true, JSON.stringify(mine));
    assert.equal(mine.mode, "MOCK");
    assert.ok(JSON.stringify(mine.data).includes(rentalId));
    const theirs = (await (await get("/api/rentals", withSession(bob))).json()) as any;
    assert.equal(theirs.ok, false);
    assert.equal(theirs.code, "RENTER_NOT_FOUND", "bob has no renter identity yet; the dashboard does not create one");
    assert.equal((await cf.renter(`${tenantFor("bob")}/demo`, "dashboardExists", `${tenantFor("bob")}/demo`)) as boolean, false);
    const comp = (await (await get(`/api/rentals/${rentalId}/composition`, withSession(bob))).json()) as any;
    assert.equal(comp.ok, false);
  });

  test("no session, a forged, tampered, expired or foreign-key cookie: 401 on /api, redirect to /login on /", async () => {
    const now = Math.floor(Date.now() / 1000);
    const forged = sealSession("x".repeat(40), { tenant: tenantFor("alice"), profile: "demo", exp: now + 3600 });
    const [v, body, mac] = alice.split(".");
    const otherBody = Buffer.from(JSON.stringify({ t: tenantFor("bob"), p: "demo", exp: now + 3600 })).toString("base64url");
    const cases: Record<string, Record<string, string>> = {
      none: {},
      forged: withSession(forged),
      tampered: withSession(`${v}.${otherBody}.${mac}`),
      truncated: withSession(`${v}.${body}`),
      garbage: withSession("v1.%%%.%%%"),
    };
    for (const [name, h] of Object.entries(cases)) {
      const api = await get("/api/policy", h);
      assert.equal(api.status, 401, name);
      assert.equal(((await api.json()) as any).code, "UNAUTHENTICATED", name);
      const page = await get("/", h);
      assert.equal(page.status, 302, name);
      assert.equal(page.headers.get("location"), "/login", name);
    }
    // The same cookie is valid under its own key until exp, then not (expiry is enforced, not only Max-Age).
    assert.ok(openSession("x".repeat(40), forged, now));
    assert.equal(openSession("x".repeat(40), forged, now + 3601), null, "expired");
  });

  test("GET only (HEAD 405 too, Allow: GET); Host must be the configured hostname; cross-origin Origin refused; no CORS", async () => {
    const h = withSession(alice);
    const checks = {
      post: (await get("/api/rentals", h, "POST")).status,
      put: (await get(`/api/rentals/${rentalId}/composition`, h, "PUT")).status,
      del: (await get("/api/policy", h, "DELETE")).status,
      head: (await get("/", h, "HEAD")).status,
      headApi: (await get("/api/policy", h, "HEAD")).status,
      postLogin: (await get("/login", {}, "POST")).status,
      foreignHost: (await cf.fetch("https://evil.example/api/policy", { headers: h })).status,
      rebindHost: (await cf.fetch("https://dashboard.payg.test.evil.example/api/policy", { headers: h })).status,
      foreignOrigin: (await get("/api/policy", { ...h, origin: "https://evil.example" })).status,
      httpOrigin: (await get("/api/policy", { ...h, origin: "http://dashboard.payg.test" })).status,
      sameOrigin: (await get("/api/policy", { ...h, origin: DASH })).status,
      traversal: (await get("/../../package.json", h)).status,
      badId: (await get("/api/rentals/..%2F..%2Fetc/composition", h)).status,
      malformedId: (await get("/api/rentals/%E0%A4%A/composition", h)).status,
      malformedPay: (await get("/api/rentals/%ZZ%/payments", h)).status,
      badCategory: (await get("/api/rentals?category=nope", h)).status,
      badLimit: (await get("/api/rentals?limit=51", h)).status,
      unknown: (await get("/api/secrets", h)).status,
      aliveAfterMalformed: (await get("/api/policy", h)).status,
    };
    assert.deepEqual(checks, {
      post: 405,
      put: 405,
      del: 405,
      head: 405,
      headApi: 405,
      postLogin: 405,
      foreignHost: 403,
      rebindHost: 403,
      foreignOrigin: 403,
      httpOrigin: 403,
      sameOrigin: 200,
      traversal: 404,
      badId: 400,
      malformedId: 400,
      malformedPay: 400,
      badCategory: 400,
      badLimit: 400,
      unknown: 404,
      aliveAfterMalformed: 200,
    });
    const allow = await get("/api/policy", h, "HEAD");
    assert.equal(allow.headers.get("allow"), "GET");
    const ok = await get("/api/policy", h);
    assert.equal(ok.headers.get("access-control-allow-origin"), null);
    assert.match(ok.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.equal(ok.headers.get("x-frame-options"), "DENY");
  });

  test("static files: the unchanged Node dashboard files, from the allow-list only, with the security headers", async () => {
    const { readFileSync } = await import("node:fs");
    const { DASHBOARD_PUBLIC_DIR } = await import("../src/build.ts");
    for (const [path, file, type] of [
      ["/app.js", "app.js", /text\/javascript/],
      ["/present.js", "present.js", /text\/javascript/],
      ["/app.css", "app.css", /text\/css/],
    ] as const) {
      const r = await get(path);
      assert.equal(r.status, 200, path);
      assert.match(r.headers.get("content-type") ?? "", type);
      assert.match(r.headers.get("content-security-policy") ?? "", /default-src 'none'/);
      assert.equal(await r.text(), readFileSync(`${DASHBOARD_PUBLIC_DIR}/${file}`, "utf8"), path);
    }
    const html = await get("/", withSession(alice));
    assert.equal(html.status, 200);
    assert.equal(await html.text(), readFileSync(`${DASHBOARD_PUBLIC_DIR}/index.html`, "utf8"), "single profile: index.html unchanged");
    for (const p of ["/index.htm", "/public/app.js", "/dashboard/app.js", "/app.js/", "/.dev.vars", "/payg-dashboard.mjs"])
      assert.equal((await get(p, withSession(alice))).status, 404, p);
  });

  test("profile switcher only with both profiles; default demo; each profile sees only its renter identity", async () => {
    const ro = await connect(asCf4(), "alice", "readonly");
    assert.equal((await ro.call("list_rentals")).ok, true);
    await ro.close();
    const html = await (await get("/", withSession(alice))).text();
    assert.match(html, /data-testid="profile-switcher"/);
    assert.match(html, /href="\/profile\?p=demo" data-profile="demo" aria-current="page"/);
    assert.match(html, /href="\/profile\?p=readonly" data-profile="readonly">/);
    const sw = await get("/profile?p=readonly", withSession(alice));
    assert.equal(sw.status, 302);
    const set = (sw.headers as any).getSetCookie()[0] as string;
    assert.match(set, /SameSite=Strict/);
    const ros = /__Host-payg_session=([^;]+)/.exec(set)![1];
    const now = Math.floor(Date.now() / 1000);
    const before = JSON.parse(Buffer.from(alice.split(".")[1], "base64url").toString());
    const afterSw = JSON.parse(Buffer.from(ros.split(".")[1], "base64url").toString());
    assert.equal(afterSw.p, "readonly");
    assert.equal(afterSw.exp, before.exp, "switching never extends the session");
    assert.ok(afterSw.exp > now);
    const list = (await (await get("/api/rentals", withSession(ros))).json()) as any;
    assert.equal(list.ok, true, JSON.stringify(list));
    assert.ok(!JSON.stringify(list.data).includes(rentalId), "readonly renter does not see the demo renter's rentals");
    const pol = (await (await get("/api/policy", withSession(ros))).json()) as any;
    assert.equal(pol.data.limits, null);
    assert.equal((await get("/profile?p=demo", withSession(bob))).status, 404, "bob has no demo renter");
    assert.equal((await get("/profile?p=admin", withSession(alice))).status, 400);
    assert.equal((await get("/profile?p=demo")).status, 302, "no session: to /login");
  });

  test("DashboardApi re-validates every read (defence in depth) and only reads", async () => {
    const T = tenantFor("alice");
    for (const bad of [
      [T, "demo", { kind: "secrets" }],
      [T, "demo", { kind: "composition", rentalId: "../x" }],
      [T, "admin", { kind: "policy" }],
      ["not-a-tenant", "demo", { kind: "policy" }],
      [T, "demo", { kind: "rentals", limit: 0 }],
    ]) {
      const r = await cf.dashApi("read", ...bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    assert.deepEqual(await cf.dashApi("profiles", T), ["demo", "readonly"]);
    assert.deepEqual(await cf.dashApi("profiles", tenantFor("bob")), []);
    const stats = await cf.renter(`${T}/demo`, "stats");
    assert.equal(stats.coordinatorsBuilt, 1, "one coordinator, inside RenterDO (D-2 condition 3)");
  });

  test("the dashboard's categories equal the read model's", () => {
    assert.deepEqual([...RENTAL_CATEGORIES], ["active", "pending", "ended", "refund", "refused", "unknown"]);
  });

  test("nothing left workerd", () => {
    assert.deepEqual(cf.outbound, []);
  });
});

describe("Task 015 CF-5: MOCK only and secret refusal", () => {
  for (const [name, opts, code] of [
    ["no DASHBOARD_SESSION_SECRET", { sessionSecret: null }, "DASHBOARD_SESSION_SECRET_MISSING"],
    ["a short DASHBOARD_SESSION_SECRET", { sessionSecret: "short" }, "DASHBOARD_SESSION_SECRET_MISSING"],
    ["PAYG_PAYMENT_MODE=live", { dashboardEnv: { PAYG_PAYMENT_MODE: "live" } }, "LIVE_MODE_NOT_AUTHORIZED"],
    ["an indexer URL", { dashboardEnv: { PAYG_INDEXER_URL: "https://testnet-idx.example" } }, "SETTLEMENT_URL_NOT_ALLOWED"],
    ["a facilitator URL", { dashboardEnv: { FACILITATOR_URL: "https://f.example" } }, "SETTLEMENT_URL_NOT_ALLOWED"],
  ] as const) {
    test(`${name}: every request refused with ${code}, nothing served`, async () => {
      const c = await startCf5(opts as any);
      try {
        for (const p of ["/", "/login", "/api/policy", "/app.js"]) {
          const r = await c.fetch(`${DASH}${p}`, { redirect: "manual" });
          assert.equal(r.status, 503, p);
          assert.equal(((await r.json()) as any).error, code, p);
        }
      } finally {
        await c.close();
      }
    });
  }
});
