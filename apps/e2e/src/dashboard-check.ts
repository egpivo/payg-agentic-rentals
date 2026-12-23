// Task 011 Phase 1B + Task 014 (Rental Operations Console): the local dashboard against the REAL
// runtime — the multi-process topology (MOCK payments, 127.0.0.1 only), a real customer MCP, a real
// `npm run dashboard` process and a real headless Chromium (Playwright, loopback only):
//   D1 data integrity (API == MCP read tools; metrics, tree rows and payments == read model; live updates)
//   D2 recursive composition (nested composites, expand / collapse, selection, node detail)
//   D3 failure representation (provider offline → UNKNOWN/STALE + PARTIAL; recovery; refresh failure → OUTDATED)
//   D4 payment honesty (journal states, MOCK label, no chain claim, no explorer link, refund not implied)
//   D5 zero side effects (poll, navigate, expand, collapse, select, refresh: counters unchanged)
//   D6 security (127.0.0.1 per the OS, Host/Origin checks, GET only, no CORS, no secrets)
//   D7 visual acceptance (1920×1080 screenshots of the running app; no overflow at laptop sizes)
// Pending / rejected / unknown payments and refund stages do not occur in this run; they are covered
// by apps/rental-mcp/test/dashboard-present.test.ts against the same presentation code.
// Used by `npm run demo:dashboard` (writes docs/demo/dashboard/) and apps/e2e/test/p1b-dashboard.test.ts.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { chromium } from "playwright";
import { osListeners } from "./os-inspect.ts";
import { scanArtifact } from "./secret-scan.ts";
import { assertNoSecrets, type Customer, call, customerSecrets, levelStates, startCustomer, Transcript } from "./storyline.ts";
import { isAlive, NODE_ARGS, ROOT, startTopology, type Topology, until } from "./topology.ts";
import { sideEffectCounters } from "./visibility.ts";

const DASHBOARD = join(ROOT, "apps/rental-mcp/src/dashboard/main.ts");

interface Dash {
  proc: ChildProcess;
  url: string;
  stderr: () => string;
}

async function startDashboard(t: Topology, m: Customer): Promise<Dash> {
  let err = "";
  const proc = spawn(process.execPath, [...NODE_ARGS, DASHBOARD], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      PAYG_PAYMENT_MODE: "mock",
      PAYG_PROVIDER_URL: m.providerUrl,
      PAYG_DEVICE_URL: m.providerUrl,
      PAYG_MCP_HOME: m.home,
      PAYG_MCP_CAPABILITY: "reserve",
      PAYG_DASHBOARD_PORT: "0",
      ...t.guardEnv("dashboard"),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  proc.stderr?.on("data", (c) => {
    err += c.toString();
  });
  const url = await until(
    "dashboard ready",
    () => {
      const l = err.split("\n").find((x) => x.includes('"event":"dashboard.ready"'));
      return l ? (JSON.parse(l.slice(l.indexOf("{"))).url as string) : null;
    },
    20_000,
  );
  return { proc, url, stderr: () => err };
}

/** Raw HTTP GET with explicit headers (fetch cannot set Host). Returns the status. */
const rawGet = (url: string, headers: Record<string, string>, method = "GET", rawPath?: string) =>
  new Promise<number>((res, rej) => {
    const u = new URL(url);
    const q = request({ host: "127.0.0.1", port: u.port, path: rawPath ?? u.pathname, method, headers }, (r) => {
      r.resume();
      res(r.statusCode ?? 0);
    });
    q.on("error", rej);
    q.end();
  });

/** observedAt / generatedAt / createdAt-style clocks differ between two reads; everything else must match. */
const normalize = (x: unknown): unknown =>
  JSON.parse(JSON.stringify(x, (k, v) => (k === "observedAt" || k === "generatedAt" ? undefined : v)));

export async function runDashboardCheck(opts: { baseDir?: string; label: string; screenshotsDir?: string }) {
  const tr = new Transcript();
  const S = "dashboard";
  const gates: Record<string, string> = {};
  const shots: string[] = [];
  const t = await startTopology({ baseDir: opts.baseDir });
  const runDir = t.dir;
  const cfg = t.topo.customer;
  const victim = t.primitives.find((p) => p.providerId === t.topo.drills.componentUnavailable.providerId)!;
  const shotDir = opts.screenshotsDir ?? join(runDir, "screenshots");
  mkdirSync(shotDir, { recursive: true });
  let m: Customer | null = null;
  let d: Dash | null = null;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  const secrets: string[] = [];
  const apiBodies: string[] = [];
  try {
    m = await startCustomer(t, "dashboard", t.customerHome("dashboard", t.customerTarget.url), t.customerTarget.url);
    const r = await call(tr, S, m, "reserve_resource", {
      requestId: "p1b-dash-0001",
      resourceId: cfg.resourceId,
      durationSec: cfg.durationSec,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    const rentalId = r.data.rentalId as string;
    let a = await call(tr, S, m, "activate_rental", { rentalId });
    if (!a.ok && a.code === "PAYMENT_PENDING")
      a = await until("activation", async () => {
        const x = await call(tr, S, m!, "activate_rental", { rentalId });
        return x.ok ? x : null;
      });
    assert.equal(a.ok, true, JSON.stringify(a));
    await until("every level ACTIVE", () => {
      const ls = levelStates(t, rentalId);
      return ls.length === 6 && ls.every((l) => l.providerState === "ACTIVE" && (l.compositeState ?? "ACTIVE") === "ACTIVE") ? ls : null;
    });

    d = await startDashboard(t, m);
    const base = d.url.replace(/\/$/, "");
    const api = async (path: string, init: RequestInit = {}) => {
      const res = await fetch(`${base}${path}`, init);
      const text = await res.text();
      apiBodies.push(text);
      return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
    };

    // ---------------------------------------------------------------- B3 security
    const listen = osListeners(d.proc.pid!);
    assert.ok(listen.listening.length >= 1, `dashboard listening (${listen.method})`);
    for (const l of listen.listening) assert.match(l, /^127\.0\.0\.1:\d+$/, `dashboard listens on ${l}`);
    const port = new URL(d.url).port;
    const checks = {
      post: (await api("/api/rentals", { method: "POST" })).status,
      put: (await api(`/api/rentals/${rentalId}/composition`, { method: "PUT" })).status,
      del: (await api("/api/policy", { method: "DELETE" })).status,
      foreignHost: await rawGet(`${base}/api/policy`, { Host: "evil.example" }),
      rebindHost: await rawGet(`${base}/api/policy`, { Host: `evil.example:${port}` }),
      ownHost: await rawGet(`${base}/api/policy`, { Host: `127.0.0.1:${port}` }),
      foreignOrigin: await rawGet(`${base}/api/policy`, { Host: `127.0.0.1:${port}`, Origin: "http://evil.example" }),
      sameOrigin: await rawGet(`${base}/api/policy`, { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` }),
      traversal: (await api("/../../package.json")).status,
      badId: (await api("/api/rentals/..%2F..%2Fetc/composition")).status,
      head: await rawGet(`${base}/`, { Host: `127.0.0.1:${port}` }, "HEAD"),
      headApi: await rawGet(`${base}/api/policy`, { Host: `127.0.0.1:${port}` }, "HEAD"),
      malformedId: await rawGet(`${base}/`, { Host: `127.0.0.1:${port}` }, "GET", "/api/rentals/%E0%A4%A/composition"),
      malformedPay: await rawGet(`${base}/`, { Host: `127.0.0.1:${port}` }, "GET", "/api/rentals/%ZZ%/payments"),
      aliveAfterMalformed: await rawGet(`${base}/api/policy`, { Host: `127.0.0.1:${port}` }),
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
    });
    assert.equal(d.proc.exitCode, null, "dashboard still running after malformed requests");
    const mal = await api("/api/rentals/%E0%A4%A/composition");
    assert.equal(mal.status, 400);
    assert.equal((mal.body as { code?: string }).code, "BAD_REQUEST");
    const allow = await fetch(`${base}/api/policy`, { method: "HEAD" });
    assert.equal(allow.headers.get("allow"), "GET");
    const ok = await api("/api/policy");
    assert.equal(ok.headers.get("access-control-allow-origin"), null, "no CORS header");
    assert.match(ok.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    tr.add(S, "d6.http_checks", { listening: listen, checks, csp: ok.headers.get("content-security-policy") });

    // ---------------------------------------------------------------- B1 API == MCP read tools
    const pairs: [string, string, Record<string, unknown>][] = [
      ["/api/rentals", "list_rentals", {}],
      [`/api/rentals/${rentalId}/composition`, "get_composition", { rentalId }],
      [`/api/rentals/${rentalId}/payments`, "get_payment_evidence", { rentalId }],
      ["/api/policy", "get_policy", {}],
    ];
    for (const [path, tool, args] of pairs) {
      const viaApi = (await api(path)).body;
      const viaMcp = await call(tr, S, m, tool, args);
      assert.deepEqual(normalize(viaApi), normalize(viaMcp), `${path} equals ${tool}`);
    }
    tr.add(S, "d1.api_equals_mcp", { routes: pairs.map((p) => `${p[0]} == ${p[1]}`) });

    // ---------------------------------------------------------------- browser session (Task 014 console)
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
    const external: string[] = [];
    await ctx.route("**/*", (route) => {
      const u = new URL(route.request().url());
      if (u.hostname !== "127.0.0.1") {
        external.push(u.host);
        return route.abort();
      }
      return route.continue();
    });
    const page = await ctx.newPage();
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${e.message}`));
    // Poll overlap monitor (browser side): concurrent /api/policy requests must never exceed 1.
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

    const before = await sideEffectCounters(t, [m]);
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
    const walkApi = (n: any, out: any[] = []) => {
      out.push(n);
      for (const c of n.children) walkApi(c, out);
      return out;
    };

    // ---- Overview
    await page.goto(`${d.url}#/`);
    await page.getByTestId("rental-row").first().waitFor();
    await until("overview metrics", async () => ((await page.getByTestId("kpi-nodes").getAttribute("data-value")) === "6" ? true : null));
    assert.ok(await page.getByTestId("mock-banner").isVisible(), "MOCK banner on the overview");
    assert.match((await page.getByTestId("mock-banner").textContent()) ?? "", /MOCK/);
    assert.equal(await page.getByTestId("runtime-mode").textContent(), "MOCK mode");
    assert.equal(await page.getByTestId("rental-category").first().textContent(), "active");
    assert.match((await page.getByTestId("system-status").textContent()) ?? "", /All providers responding/);
    assert.match((await page.getByTestId("refresh-state").textContent()) ?? "", /Last refresh \d/);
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
    // Scope: one global metric (every rental of this agent), the rest for the selected rental.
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
    assert.match((await page.getByTestId("kpi-active").textContent()) ?? "", /Global · all agent rentals.*Agent active rentals/);
    assert.match((await page.getByTestId("kpi-nodes").textContent()) ?? "", /^Selected rental/);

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
    assert.equal(
      await page.locator("[data-testid=payment-steps] li.done").count(),
      4,
      "authorized → signed → submitted → confirmed all reached",
    );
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
    const after = await sideEffectCounters(t, [m]);
    assert.deepEqual(after, before, "a dashboard session changed payment-side state");
    tr.add(S, "d5.zero_side_effects", { counters: after });
    assert.equal(maxInflight, 1, "polls never overlap");
    gates["D5 zero side effects (poll, navigate, expand/collapse, select, refresh: all counters unchanged)"] = "PASS";

    // ---- D3 provider offline → UNKNOWN/STALE + PARTIAL; recovery
    await page.getByTestId("tab-rentals").click();
    await t.killPrimitive(victim.providerId);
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
    await t.restorePrimitive(victim.providerId);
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

    // ---- D3 dashboard refresh failure → OUTDATED (last data kept, nothing shown as live)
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
    gates["D3 failure representation (offline → UNKNOWN/STALE + PARTIAL, recovery → ACTIVE/COMPLETE, refresh failure → OUTDATED)"] = "PASS";

    // ---- live update without reload: release → every node ENDED, every release obligation done
    const rel = await call(tr, S, m, "release_rental", { rentalId });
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
    gates["D1 data integrity (metrics, tree rows and payments == read model; live updates without reload)"] = "PASS";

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
    assert.deepEqual(external, [], "the page made no non-loopback request");
    assert.deepEqual(
      consoleErrors.filter((e) => !/Failed to load resource|ERR_FAILED/.test(e)),
      [],
      "no page errors",
    );
    // ---------------------------------------------------------------- B3 secrets + clean stop
    secrets.push(...customerSecrets(m.home), ...t.secretValues);
    assertNoSecrets(apiBodies.join("\n"), secrets);
    assertNoSecrets(d.stderr(), secrets);
    const html = await page.content();
    assertNoSecrets(html, secrets);
    assert.deepEqual(scanArtifact(apiBodies.join("\n")), [], "secret scan of every API body");
    await browser.close();
    browser = null;
    const exited = new Promise<number | null>((res) => d!.proc.once("exit", (c) => res(c)));
    d.proc.kill("SIGTERM");
    assert.equal(await exited, 0, "dashboard stops cleanly on SIGTERM");
    gates["D6 security (127.0.0.1 per OS, Host/Origin 403, GET only incl. HEAD 405, no CORS, CSP, no secrets)"] = "PASS";
  } finally {
    await browser?.close().catch(() => {});
    if (d && d.proc.exitCode === null) d.proc.kill("SIGKILL");
    await m?.close().catch(() => {});
    const pidsBefore = t.pids().map((p) => p.pid);
    await t.teardown();
    await until("no topology process left", () => pidsBefore.every((p) => !isAlive(p)), 15_000);
    assert.ok(!existsSync(runDir), "run directory removed");
  }
  const transcript = { run: opts.label, mode: "MOCK", gates, screenshots: shots.map((s) => s.replace(ROOT, ".")), steps: tr.steps };
  const serialized = JSON.stringify(transcript, null, 2).replaceAll(runDir, "<run>");
  assertNoSecrets(serialized, secrets);
  return { transcript, serialized };
}
