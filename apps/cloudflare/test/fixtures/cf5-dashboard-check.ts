// Task 015 CF-5 exit criterion: the Workers port of apps/e2e/src/dashboard-check.ts (Task 011 Phase 1B +
// Task 014, Gates D1–D7). The same Rental Operations Console (the unchanged static files) against the
// Workers runtime in Miniflare instead of the multi-process Node topology: the CF-3 D2 tree
// (4 primitives, 2 composites), a remote MCP session (CF-4) as the customer, payg-dashboard (CF-5)
// signed in through payg-mcp's OAuth (stub IdP), and a real headless Chromium (Playwright).
//   D1 data integrity (API == MCP read tools; metrics, tree rows and payments == read model; live updates)
//   D2 recursive composition (nested composites, expand / collapse, selection, node detail)
//   D3 failure representation (provider down -> UNKNOWN/STALE + PARTIAL; recovery; refresh failure -> OUTDATED)
//   D4 payment honesty (journal states, MOCK label, no chain claim, no explorer link, refund not implied)
//   D5 zero side effects (API reads, poll, navigate, expand, collapse, select, refresh: payment-side state unchanged)
//   D6 security (session cookie required; Host/Origin checks, GET only, no CORS, CSP; no secrets)
//   D7 visual acceptance (1920×1080 screenshots of the running app; no overflow at laptop sizes)
//
// What differs from the Node check, and why:
// - No process or port: every request is dispatched in-process to workerd. "127.0.0.1 per the OS" and
//   "stops cleanly on SIGTERM" have no Workers equivalent; the Host check is against the configured
//   hostname (design §2.2). A "provider offline" is the provider DO's test-build-only `setDown` switch
//   (the CF-3 drill C switch), not a killed process.
// - Evidence is read through each DO's test-build-only `dumpTables()` RPC instead of SQLite files
//   (design §5.1), and D5 compares the payment-side tables themselves, not only counters.
// - The browser reaches https://dashboard.payg.test through Playwright request interception: each
//   request is answered by Miniflare's dispatchFetch (nothing listens on a socket; every other host is
//   aborted and recorded). The session cookie comes from a real sign-in done first on the HTTP level
//   (its attributes are asserted in cf5-dashboard-session.test.ts) and is attached to the browser's
//   dashboard requests by that interceptor.
// - The HTTP-level gates (D6, D1 API == MCP, D5 over the API, D3 over the API) run before the browser
//   starts, so they are checked even where Chromium cannot be launched.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";
import topo from "../../../../config/demo/d2-topology.json" with { type: "json" };
import { scanArtifact } from "../../../e2e/src/secret-scan.ts";
import { privateTempDir } from "../../../rental-server/test/helpers.ts";
import { SESSION_COOKIE } from "../../src/dashboard/session.ts";
import type { Cf3, Dump } from "./cf3-harness.ts";
import { until } from "./cf3-harness.ts";
import { A_ID, levelStates, tree } from "./cf3-tree.ts";
import { type Cf4, connect, type McpSession, tenantFor } from "./cf4-harness.ts";
import { type Cf5, DASH, DashBrowser, startCf5 } from "./cf5-harness.ts";

const SANDBOX_HOSTS = new Set(["dashboard.payg.test"]);
const PAYMENT_SIDE_TABLES = [
  "rentals",
  "renewals",
  "payment_events",
  "access_tokens",
  "releases",
  "composite_rentals",
  "component_links",
  "refund_intents",
  "accounting_entries",
  "reservation_commitments",
];

/** observedAt / generatedAt clocks differ between two reads; everything else must match. */
const normalize = (x: unknown): unknown =>
  JSON.parse(JSON.stringify(x, (k, v) => (k === "observedAt" || k === "generatedAt" ? undefined : v)));

const walkApi = (n: any, out: any[] = []) => {
  out.push(n);
  for (const c of n.children) walkApi(c, out);
  return out;
};

function assertNoSecrets(serialized: string, secrets: string[]) {
  for (const s of secrets) if (s && s.length >= 16) assert.ok(!serialized.includes(s), "output contains a secret value");
}

/** Secrets of a renter (renterKeys, access tokens, signed bytes, sealed key) from its DO storage. */
function renterSecrets(dump: Dump): string[] {
  const out: string[] = [];
  const walk = (v: unknown, k = "") => {
    if (typeof v === "string") {
      if (/renterKey|accessToken|signedTxnB64|token|key|sealed/i.test(k) && v.length >= 16) out.push(v);
    } else if (Array.isArray(v)) for (const x of v) walk(x, k);
    else if (v && typeof v === "object") for (const [kk, vv] of Object.entries(v)) walk(vv, kk);
  };
  for (const r of dump.payg_protected_files ?? []) {
    try {
      walk(JSON.parse(String(r.json)));
    } catch {}
  }
  for (const r of dump.renter_mock_key ?? []) out.push(String(r.sealed));
  return out;
}

/**
 * A composite caches what it last OBSERVED of each component (`components[].observed`, its `at`, and
 * the row's `updated_at`); every status read refreshes that cache, whoever reads (the same on Node).
 * It is not payment-side state, so D5 compares everything else of the row: state, phase, price,
 * component rental ids, payment refs and statuses, obligations, customer payment and refund txids.
 */
function withoutObservation(table: string, row: Record<string, any>) {
  if (table !== "composite_rentals") return row;
  const rec = JSON.parse(String(row.record_json));
  for (const c of rec.components ?? []) delete c.observed;
  const { updated_at: _u, record_json: _r, ...rest } = row;
  return { ...rest, record: rec };
}

/**
 * Everything a payment-side effect would change: the renter's signatures and journal, every
 * payment-side table of every DO in the rental's tree, and the mock facilitator's settlements and
 * settle calls. Taken before and after a batch of dashboard reads.
 */
async function sideEffects(cf: Cf5, tenant: string, renter: string, rentalId: string) {
  const stats = await cf.renter(renter, "stats");
  const rdump: Dump = await cf.renter(renter, "dumpTables");
  const payments = JSON.parse(String((rdump.payg_protected_files ?? []).find((r) => r.name === "payments")?.json ?? "{}"));
  const secrets = JSON.parse(String((rdump.payg_protected_files ?? []).find((r) => r.name === "secrets")?.json ?? "{}"));
  const levels = await tree(cf as unknown as Cf3, tenant, rentalId);
  const fac = await cf.evidence(tenant);
  return {
    customerSignatures: stats.signatures,
    coordinators: stats.coordinatorsBuilt,
    customerJournal: (payments.payments ?? []).map((p: any) => `${p.paymentId}:${p.state}`),
    customerSecrets: secrets,
    tables: Object.fromEntries(
      levels.map((l) => [
        l.id,
        Object.fromEntries(
          PAYMENT_SIDE_TABLES.filter((t) => t in l.dump).map((t) => [t, l.dump[t].map((row) => withoutObservation(t, row))]),
        ),
      ]),
    ),
    facilitatorSettlements: fac.settlements.length,
    facilitatorSettleCalls: fac.calls.filter((c: any) => c.kind === "settle").length,
  };
}

export async function runCfDashboardCheck(opts: { label: string; screenshotsDir?: string }) {
  const gates: Record<string, string> = {};
  const shots: string[] = [];
  const steps: { step: string; detail: unknown }[] = [];
  const add = (step: string, detail: unknown) => steps.push({ step, detail });
  const cust = topo.customer;
  const VICTIM = topo.drills.componentUnavailable.providerId;
  const T = tenantFor("alice");
  const RENTER = `${T}/demo`;
  const shotDir = opts.screenshotsDir ?? privateTempDir("payg-cf5-shots-");
  mkdirSync(shotDir, { recursive: true });
  const cf = await startCf5();
  let m: McpSession | null = null;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  const apiBodies: string[] = [];
  const secrets: string[] = [...cf.secretValues];
  try {
    // ---------------------------------------------------------------- customer: remote MCP (CF-4)
    m = await connect(cf as unknown as Cf4, "alice", "demo");
    const r = await m.call("reserve_resource", { requestId: "cf5-dash-0001", resourceId: cust.resourceId, durationSec: cust.durationSec });
    assert.equal(r.ok, true, JSON.stringify(r));
    const rentalId = r.data.rentalId as string;
    let a = await m.call("activate_rental", { rentalId });
    if (!a.ok && a.code === "PAYMENT_PENDING")
      a = await until("activation", async () => {
        const x = await m!.call("activate_rental", { rentalId });
        return x.ok ? x : null;
      });
    assert.equal(a.ok, true, JSON.stringify(a));
    await until("every level ACTIVE", async () => {
      const ls = await levelStates(cf as unknown as Cf3, T, rentalId);
      return ls.length === 6 && ls.every((l) => l.providerState === "ACTIVE" && (l.compositeState ?? "ACTIVE") === "ACTIVE") ? ls : null;
    });
    assert.equal((await levelStates(cf as unknown as Cf3, T, rentalId))[0].id, A_ID);

    // ---------------------------------------------------------------- dashboard sign-in (D-10(a))
    const b = new DashBrowser(cf);
    const signIn = await b.signIn("alice");
    assert.equal(signIn.final.status, 200);
    const session = b.session();
    assert.ok(session, "signed in");
    secrets.push(session, ...renterSecrets(await cf.renter(RENTER, "dumpTables")));
    const cookie = `${SESSION_COOKIE}=${session}`;
    const api = async (path: string, init: RequestInit = {}, withCookie = true) => {
      const headers = new Headers(init.headers);
      if (withCookie) headers.set("cookie", cookie);
      const res = await cf.fetch(`${DASH}${path}`, { ...init, headers, redirect: "manual" });
      const text = await res.text();
      apiBodies.push(text);
      let body: any = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      return { status: res.status, headers: res.headers, body };
    };
    const raw = async (url: string, headers: Record<string, string>, method = "GET") =>
      (await cf.fetch(url, { method, headers: { cookie, ...headers }, redirect: "manual" })).status;

    // ---------------------------------------------------------------- D6 security (HTTP level)
    const checks = {
      post: (await api("/api/rentals", { method: "POST" })).status,
      put: (await api(`/api/rentals/${rentalId}/composition`, { method: "PUT" })).status,
      del: (await api("/api/policy", { method: "DELETE" })).status,
      foreignHost: await raw("https://evil.example/api/policy", {}),
      rebindHost: await raw("https://dashboard.payg.test:8443/api/policy", {}),
      ownHost: await raw(`${DASH}/api/policy`, {}),
      foreignOrigin: await raw(`${DASH}/api/policy`, { origin: "https://evil.example" }),
      sameOrigin: await raw(`${DASH}/api/policy`, { origin: DASH }),
      traversal: (await api("/../../package.json")).status,
      badId: (await api("/api/rentals/..%2F..%2Fetc/composition")).status,
      head: await raw(`${DASH}/`, {}, "HEAD"),
      headApi: await raw(`${DASH}/api/policy`, {}, "HEAD"),
      malformedId: (await api("/api/rentals/%E0%A4%A/composition")).status,
      malformedPay: (await api("/api/rentals/%ZZ%/payments")).status,
      aliveAfterMalformed: (await api("/api/policy")).status,
      noSessionApi: (await api("/api/policy", {}, false)).status,
      noSessionPage: (await api("/", {}, false)).status,
    };
    assert.deepEqual(checks, {
      post: 405,
      put: 405,
      del: 405,
      foreignHost: 403,
      rebindHost: 403,
      ownHost: 200,
      foreignOrigin: 403,
      sameOrigin: 200,
      traversal: 404,
      badId: 400,
      head: 405,
      headApi: 405,
      malformedId: 400,
      malformedPay: 400,
      aliveAfterMalformed: 200,
      noSessionApi: 401,
      noSessionPage: 302,
    });
    const mal = await api("/api/rentals/%E0%A4%A/composition");
    assert.equal(mal.body.code, "BAD_REQUEST");
    const allow = await cf.fetch(`${DASH}/api/policy`, { method: "HEAD", headers: { cookie } });
    assert.equal(allow.headers.get("allow"), "GET");
    const ok = await api("/api/policy");
    assert.equal(ok.headers.get("access-control-allow-origin"), null, "no CORS header");
    assert.match(ok.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    add("d6.http_checks", { checks, csp: ok.headers.get("content-security-policy") });

    // ---------------------------------------------------------------- D1 API == MCP read tools
    const pairs: [string, string, Record<string, unknown>][] = [
      ["/api/rentals", "list_rentals", {}],
      [`/api/rentals/${rentalId}/composition`, "get_composition", { rentalId }],
      [`/api/rentals/${rentalId}/payments`, "get_payment_evidence", { rentalId }],
      ["/api/policy", "get_policy", {}],
    ];
    for (const [path, tool, args] of pairs) {
      const viaApi = (await api(path)).body;
      const viaMcp = await m.call(tool, args);
      assert.deepEqual(normalize(viaApi), normalize(viaMcp), `${path} equals ${tool}`);
    }
    add("d1.api_equals_mcp", { routes: pairs.map((p) => `${p[0]} == ${p[1]}`) });
    // D4 on the HTTP level: the hosted runtime's confirmed MOCK payment (persistent MOCK key, CF-4) is
    // labeled "mock" by the read model, like the Node runtime's ephemeral key.
    const pay0 = (await api(`/api/rentals/${rentalId}/payments`)).body.data;
    assert.deepEqual(
      pay0.customer.map((c: any) => [c.state, c.settlement]),
      [["confirmed", "mock"]],
    );

    // ---------------------------------------------------------------- D5 over the API (repeated reads)
    const before = await sideEffects(cf, T, RENTER, rentalId);
    // Across second boundaries, so a timestamp written by a read could not hide inside one second.
    for (let i = 0; i < 3; i++) {
      for (const [path] of pairs) assert.equal((await api(path)).status, 200, path);
      await new Promise((r) => setTimeout(r, 1100));
    }
    assert.deepEqual(await sideEffects(cf, T, RENTER, rentalId), before, "dashboard API reads changed payment-side state");

    // ---------------------------------------------------------------- D3 over the API (provider down -> UNKNOWN, recovery)
    const nodeOf = async (path: string) =>
      walkApi((await api(`/api/rentals/${rentalId}/composition`)).body.data.root).find((n: any) => n.path === path);
    assert.deepEqual(await cf.op("provider", T, VICTIM, "setDown", true), { down: true });
    const down = await until("livestream not LIVE", async () => {
      const n = await nodeOf("event/livestream");
      return n && n.freshness !== "LIVE" ? n : null;
    });
    assert.equal(down.rentalStatus, "UNKNOWN");
    assert.deepEqual(await cf.op("provider", T, VICTIM, "setDown", false), { down: false });
    await until("livestream LIVE again", async () => ((await nodeOf("event/livestream"))?.freshness === "LIVE" ? true : null));
    add("d3.api_outage", { down: { state: down.rentalStatus, freshness: down.freshness } });

    // ---------------------------------------------------------------- browser session (Task 014 console)
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
    const external: string[] = [];
    await ctx.route("**/*", async (route) => {
      const q = route.request();
      const u = new URL(q.url());
      if (!SANDBOX_HOSTS.has(u.hostname) || u.protocol !== "https:") {
        external.push(u.host);
        return route.abort();
      }
      const headers: Record<string, string> = { cookie };
      for (const [k, v] of Object.entries(q.headers())) if (["accept", "origin", "content-type"].includes(k)) headers[k] = v;
      const body = q.method() === "GET" || q.method() === "HEAD" ? undefined : (q.postDataBuffer() ?? undefined);
      const res = await cf.fetch(q.url(), { method: q.method(), headers, body, redirect: "manual" });
      const out: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        if (k !== "set-cookie") out[k] = v;
      });
      return route.fulfill({ status: res.status, headers: out, body: Buffer.from(await res.arrayBuffer()) });
    });
    const page = await ctx.newPage();
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${e.message}`));
    let inflight = 0;
    let maxInflight = 0;
    page.on("request", (q) => {
      if (q.url().endsWith("/api/policy")) maxInflight = Math.max(maxInflight, ++inflight);
    });
    const end = (q: { url(): string }) => {
      if (q.url().endsWith("/api/policy")) inflight--;
    };
    page.on("requestfinished", end);
    page.on("requestfailed", end);

    const beforeUi = await sideEffects(cf, T, RENTER, rentalId);
    const shot = async (name: string) => {
      const f = join(shotDir, `${name}.png`);
      await page.screenshot({ path: f, fullPage: true });
      shots.push(f);
    };
    const nodeRows = () =>
      page.getByTestId("node").evaluateAll((ns) =>
        ns.map((n) => ({
          path: n.getAttribute("data-path"),
          state: n.getAttribute("data-state"),
          freshness: n.getAttribute("data-freshness"),
        })),
      );
    const kpis = () =>
      page
        .getByTestId("kpis")
        .locator("[data-value]")
        .evaluateAll((ns) => Object.fromEntries(ns.map((n) => [n.getAttribute("data-testid"), n.getAttribute("data-value")])));

    // ---- Overview
    await page.goto(`${DASH}/#/`);
    await page.getByTestId("rental-row").first().waitFor();
    await until("overview metrics", async () => ((await page.getByTestId("kpi-nodes").getAttribute("data-value")) === "6" ? true : null));
    assert.ok(await page.getByTestId("mock-banner").isVisible(), "MOCK banner on the overview");
    assert.match((await page.getByTestId("mock-banner").textContent()) ?? "", /MOCK/);
    assert.equal(await page.getByTestId("runtime-mode").textContent(), "MOCK mode");
    assert.equal(await page.getByTestId("rental-category").first().textContent(), "active");
    assert.match((await page.getByTestId("system-status").textContent()) ?? "", /All providers responding/);
    assert.match((await page.getByTestId("refresh-state").textContent()) ?? "", /Last refresh \d/);
    assert.equal(await page.getByTestId("profile-switcher").count(), 0, "one renter identity: no profile switcher");
    await shot("1-overview");

    // ---- D1 data integrity: every metric and node row equals the authoritative read model
    const compApi = (await api(`/api/rentals/${rentalId}/composition`)).body.data;
    const payApi = (await api(`/api/rentals/${rentalId}/payments`)).body.data;
    const listApi = (await api("/api/rentals")).body.data;
    const apiNodes = walkApi(compApi.root);
    const expectedKpis = {
      "kpi-active": String(listApi.counts.active ?? 0),
      "kpi-nodes": String(apiNodes.length),
      "kpi-composite": String(compApi.summary.providers.composite),
      "kpi-independent": String(compApi.summary.providers.primitive),
      "kpi-availability": `${apiNodes.filter((n: any) => n.freshness === "LIVE").length}/${apiNodes.length}`,
      "kpi-release": String(
        apiNodes.flatMap((n: any) => n.releaseObligations).filter((o: any) => o.state === "open" || o.state === "pending").length,
      ),
      "kpi-payment": "Settled (MOCK, simulated)",
    };
    assert.deepEqual(await kpis(), expectedKpis, "overview metrics == read model");
    assert.deepEqual(expectedKpis, {
      "kpi-active": "1",
      "kpi-nodes": "6",
      "kpi-composite": "2",
      "kpi-independent": "4",
      "kpi-availability": "6/6",
      "kpi-release": "0",
      "kpi-payment": "Settled (MOCK, simulated)",
    });
    assert.deepEqual(
      payApi.customer.map((c: any) => c.settlement),
      ["mock"],
      "the run has one confirmed MOCK settlement",
    );
    assert.deepEqual(
      await page
        .getByTestId("kpis")
        .locator("[data-scope]")
        .evaluateAll((ns) => ns.map((n) => [n.getAttribute("data-testid"), n.getAttribute("data-scope")])),
      [
        ["kpi-active", "global"],
        ["kpi-nodes", "selected"],
        ["kpi-composite", "selected"],
        ["kpi-independent", "selected"],
        ["kpi-availability", "selected"],
        ["kpi-release", "selected"],
        ["kpi-payment", "selected"],
      ],
    );

    // ---- D2 recursive explorer: nested rentals, expand / collapse, selection
    await page.getByTestId("rental-link").first().click();
    await page.getByTestId("tree").waitFor();
    await until("six nodes rendered", async () => ((await page.getByTestId("node").count()) === 6 ? true : null));
    assert.equal(await page.getByTestId("tab-rentals").getAttribute("aria-current"), "page");
    const rows = await nodeRows();
    assert.deepEqual(
      rows,
      apiNodes.map((n: any) => ({ path: n.path, state: n.rentalStatus ?? "", freshness: n.freshness })),
      "tree rows == read model nodes (order, state, freshness)",
    );
    for (const r0 of rows) assert.deepEqual([r0.state, r0.freshness], ["ACTIVE", "LIVE"]);
    assert.deepEqual(
      await page.getByTestId("node-kind").allTextContents(),
      apiNodes.map((n: any) => (n.kind === "composite" ? "composite" : "provider")),
    );
    assert.equal(await page.getByTestId("partial-banner").count(), 0);
    assert.equal(await page.getByTestId("settlement").first().textContent(), "Settled (MOCK, simulated)");
    assert.equal(await page.getByTestId("refund-stage").textContent(), "No refund on this rental");
    await page.locator('[data-path="event"] [data-testid=node-toggle]').click();
    assert.equal(await page.getByTestId("node").count(), 3, "collapsing 'event' hides its three children");
    await page.locator('[data-path="event"] [data-testid=node-toggle]').click();
    assert.equal(await page.getByTestId("node").count(), 6, "expanding shows them again");
    await page.locator('[data-path=""] [data-testid=node-toggle]').click();
    assert.equal(await page.getByTestId("node").count(), 1, "collapsing the root hides the whole tree");
    await page.locator('[data-path=""] [data-testid=node-toggle]').click();
    await shot("2-rental-explorer");
    await page.locator('[data-path="event/livestream"]').click();
    assert.match((await page.getByTestId("node-detail").textContent()) ?? "", /Node: event\/livestream/);
    assert.equal(await page.getByTestId("detail-status").textContent(), "ACTIVE");
    assert.equal(await page.locator('[data-path="event/livestream"]').getAttribute("aria-selected"), "true");
    await shot("3-provider-detail");
    gates["D2 recursive composition (nested composites, 6 nodes, expand/collapse, selection, detail)"] = "PASS";

    // ---- Payments and Activity views
    await page.getByTestId("tab-payments").click();
    await page.getByTestId("payments").waitFor();
    const pays = await page.getByTestId("customer-payment").evaluateAll((ns) =>
      ns.map((n) => ({
        id: n.getAttribute("data-payment-id"),
        state: n.getAttribute("data-state"),
        settlement: n.getAttribute("data-settlement"),
      })),
    );
    assert.deepEqual(
      pays,
      payApi.customer.map((c: any) => ({ id: c.paymentId, state: c.state, settlement: c.settlement })),
      "payments == journal",
    );
    assert.match((await page.getByTestId("payment-amount").first().textContent()) ?? "", /^0\.2 USDC · 200000 base units · ASA 10458941$/);
    assert.equal(await page.locator("[data-testid=payment-steps] li.done").count(), 4, "authorized → signed → submitted → confirmed");
    assert.equal(await page.getByTestId("provider-payment").count(), payApi.provider.payments.length);
    assert.ok(await page.getByTestId("policy").isVisible());
    assert.ok(await page.getByTestId("refund").isVisible());
    const payText = (await page.getByTestId("payments").textContent()) ?? "";
    assert.match(payText, /MOCK settlement · no blockchain/);
    assert.match(payText, /not on any blockchain; no explorer link/);
    assert.doesNotMatch(payText, /confirmed on-chain|on-chain confirmation|explorer\.|algoexplorer|lora\.algokit/i);
    assert.equal(await page.locator('a[href^="http"]').count(), 0, "no external link anywhere (no explorer links)");
    await shot("4-payment-evidence");
    await page.getByTestId("tab-activity").click();
    await page.getByTestId("timeline").waitFor();
    const types = await page.getByTestId("timeline-event").evaluateAll((ns) => ns.map((n) => n.getAttribute("data-type")));
    assert.equal(types[0], "Reservation created");
    for (const ty of ["Payment authorized", "Payment signed", "Payment submitted", "Payment confirmed", "Provider recorded settlement"])
      assert.ok(types.includes(ty), `timeline has ${ty}`);
    assert.equal(types.filter((x) => x === "Resource activated").length, 6);
    assert.match((await page.getByTestId("timeline-not-recorded").textContent()) ?? "", /Not recorded by the runtime/);
    await shot("5-lifecycle-timeline");
    gates["D4 payment honesty (journal states, MOCK label, no chain claim or explorer link, refund not implied)"] = "PASS";

    // ---- D5 zero side effects: poll, navigate, expand, collapse, select, refresh repeatedly
    for (let i = 0; i < 3; i++) {
      for (const tab of ["overview", "rentals", "payments", "activity", "rentals"]) {
        await page.getByTestId(`tab-${tab}`).click();
        await page.getByTestId("refresh").click();
      }
      await page.getByTestId("tree").waitFor();
      await page.locator('[data-path="event"] [data-testid=node-toggle]').click();
      await page.locator('[data-path="event"] [data-testid=node-toggle]').click();
      for (const p of ["", "event", "event/venue", "event/av", "event/livestream", "ads"]) await page.locator(`[data-path="${p}"]`).click();
    }
    await page.waitForTimeout(16_000); // let the 5 s poll run several times (observation window, not synchronization)
    await page.getByTestId("refresh").click();
    await page.getByTestId("refresh").click();
    assert.deepEqual(await sideEffects(cf, T, RENTER, rentalId), beforeUi, "a dashboard session changed payment-side state");
    add("d5.zero_side_effects", {
      compared: ["signatures", "journal", "renter secrets", ...PAYMENT_SIDE_TABLES, "facilitator settlements/settle calls"],
    });
    assert.equal(maxInflight, 1, "polls never overlap");
    gates["D5 zero side effects (API reads, poll, navigate, expand/collapse, select, refresh: payment-side state unchanged)"] = "PASS";

    // ---- D3 provider down -> UNKNOWN/STALE + PARTIAL; recovery
    await page.getByTestId("tab-rentals").click();
    await cf.op("provider", T, VICTIM, "setDown", true);
    await until(
      "livestream shown UNKNOWN",
      async () => ((await page.locator('[data-path="event/livestream"]').getAttribute("data-state")) === "UNKNOWN" ? true : null),
      15_000,
    );
    assert.ok(await page.getByTestId("partial-banner").isVisible(), "PARTIAL banner");
    assert.match((await page.getByTestId("partial-banner").textContent()) ?? "", /event\/livestream/);
    const ls = page.locator('[data-path="event/livestream"]');
    assert.notEqual(await ls.getAttribute("data-freshness"), "LIVE");
    assert.doesNotMatch((await ls.locator("[data-testid=node-state]").textContent()) ?? "", /^ACTIVE/);
    assert.equal(await ls.locator(".t-ok").count(), 0, "nothing on the unavailable node is shown as ok");
    assert.match((await ls.locator("[data-testid=node-freshness]").textContent()) ?? "", /^(STALE|UNKNOWN)$/);
    assert.equal(await page.locator('[data-path="event"]').getAttribute("data-completeness"), "PARTIAL");
    assert.equal(await page.locator('[data-path=""]').getAttribute("data-completeness"), "PARTIAL");
    assert.equal(await page.locator('[data-path="ads"]').getAttribute("data-completeness"), "COMPLETE");
    assert.equal(await page.getByTestId("kpi-availability").getAttribute("data-value"), "5/6");
    assert.match((await page.getByTestId("system-status").textContent()) ?? "", /Degraded — 1 node not confirmed/);
    await ls.click();
    assert.match((await page.getByTestId("detail-why").textContent()) ?? "", /Not confirmed now/);
    await shot("6-outage-partial");
    await cf.op("provider", T, VICTIM, "setDown", false);
    await until(
      "livestream LIVE again",
      async () => ((await page.locator('[data-path="event/livestream"]').getAttribute("data-freshness")) === "LIVE" ? true : null),
      20_000,
    );
    await until("PARTIAL cleared", async () => ((await page.getByTestId("partial-banner").count()) === 0 ? true : null), 10_000);
    assert.equal(await page.locator('[data-path="event/livestream"]').getAttribute("data-state"), "ACTIVE");
    assert.equal(await page.getByTestId("kpi-availability").getAttribute("data-value"), "6/6");
    assert.match((await page.getByTestId("system-status").textContent()) ?? "", /All providers responding/);
    await shot("7-recovered");

    // ---- D3 dashboard refresh failure -> OUTDATED (last data kept, nothing shown as live)
    await page.route("**/api/**", (route) => route.abort());
    await page.getByTestId("outdated-banner").waitFor({ state: "visible", timeout: 12_000 });
    assert.match((await page.getByTestId("outdated-banner").textContent()) ?? "", /OUTDATED/);
    assert.equal(await page.locator("[data-testid=tree] .t-ok").count(), 0, "nothing is shown as LIVE while outdated");
    assert.ok((await page.locator("[data-testid=tree] .t-outdated").count()) >= 6, "LIVE nodes are marked OUTDATED");
    assert.equal(await page.getByTestId("node").count(), 6, "last data kept");
    assert.match((await page.getByTestId("system-status").textContent()) ?? "", /outdated/i);
    await shot("8-refresh-failed-outdated");
    await page.unroute("**/api/**");
    await page.getByTestId("outdated-banner").waitFor({ state: "hidden", timeout: 12_000 });
    gates["D3 failure representation (provider down → UNKNOWN/STALE + PARTIAL, recovery → ACTIVE/COMPLETE, refresh failure → OUTDATED)"] =
      "PASS";

    // ---- live update without reload: release -> every node ENDED, every release obligation done
    const rel = await m.call("release_rental", { rentalId });
    assert.equal(rel.ok, true, JSON.stringify(rel));
    await until(
      "page shows every node ENDED",
      async () => {
        const ss = await page.getByTestId("node").evaluateAll((ns) => ns.map((n) => n.getAttribute("data-state")));
        return ss.length === 6 && ss.every((s) => s === "ENDED") ? true : null;
      },
      30_000,
    );
    await until(
      "all releases done on the page",
      async () => {
        const t2 = await page.getByTestId("tree").textContent();
        return /2\/2 released/.test(t2 ?? "") && /3\/3 released/.test(t2 ?? "") ? true : null;
      },
      30_000,
    );
    await until("release metric", async () => ((await page.getByTestId("kpi-release").getAttribute("data-value")) === "0" ? true : null));
    assert.match((await page.getByTestId("kpi-release").textContent()) ?? "", /5\/5 released/);
    const endedApi = walkApi((await api(`/api/rentals/${rentalId}/composition`)).body.data.root);
    assert.deepEqual(
      await nodeRows(),
      endedApi.map((n: any) => ({ path: n.path, state: n.rentalStatus ?? "", freshness: n.freshness })),
      "after release: tree rows == read model",
    );
    await shot("9-after-release");
    await page.getByTestId("tab-activity").click();
    await until("ended events", async () =>
      (await page.locator('[data-testid=timeline-event][data-type="Resource ended"]').count()) === 6 ? true : null,
    );
    gates["D1 data integrity (API == MCP read tools; metrics, tree rows and payments == read model; live updates without reload)"] = "PASS";

    // ---- D7 visual: laptop resolution has no horizontal overflow; screenshots from the running app
    for (const vp of [
      { width: 1920, height: 1080 },
      { width: 1440, height: 900 },
      { width: 1366, height: 768 },
    ]) {
      await page.setViewportSize(vp);
      for (const tab of ["overview", "rentals", "payments", "activity"]) {
        await page.getByTestId(`tab-${tab}`).click();
        await page.getByTestId("kpis").waitFor();
        const overflow = await page.evaluate(
          () => (globalThis as any).document.documentElement.scrollWidth - (globalThis as any).innerWidth,
        );
        assert.ok(overflow <= 0, `${tab} at ${vp.width}×${vp.height} overflows horizontally by ${overflow}px`);
        assert.doesNotMatch(
          await page.getByTestId("view").innerText(),
          /\b(null|undefined|NaN)\b|\[object /,
          `${tab}: no placeholder text`,
        );
      }
    }
    assert.equal(shots.length, 9);
    gates["D7 visual acceptance (Chromium, 1920×1080 screenshots of the running app; no overflow at 1440 and 1366)"] = "PASS";
    assert.deepEqual(external, [], "the page made no request outside the sandbox host");
    assert.deepEqual(
      consoleErrors.filter((e) => !/Failed to load resource|ERR_FAILED/.test(e)),
      [],
      "no page errors",
    );
    // ---------------------------------------------------------------- D6 secrets
    assertNoSecrets(apiBodies.join("\n"), secrets);
    assertNoSecrets(await page.content(), secrets);
    assert.deepEqual(scanArtifact(apiBodies.join("\n")), [], "secret scan of every API body");
    const logs: string[] = await cf.renter(RENTER, "logs");
    assertNoSecrets(logs.join("\n"), secrets);
    assert.deepEqual(cf.outbound, [], "nothing left workerd");
    await browser.close();
    browser = null;
    gates[
      "D6 security (session cookie required; Host/Origin 403, GET only incl. HEAD 405, no CORS, CSP; no secrets; nothing leaves workerd)"
    ] = "PASS";
  } finally {
    await browser?.close().catch(() => {});
    await m?.close().catch(() => {});
    await cf.close();
  }
  const transcript = { run: opts.label, mode: "MOCK", runtime: "workers (local Miniflare)", gates, screenshots: shots.length, steps };
  const serialized = JSON.stringify(transcript, null, 2);
  assertNoSecrets(serialized, secrets);
  return { transcript, serialized };
}
