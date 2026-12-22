// Task 011 Phase 1B (Gates B1–B6): the local dashboard against the REAL runtime — the multi-process
// topology (MOCK payments, 127.0.0.1 only), a real customer MCP, a real `npm run dashboard` process
// and a real headless browser (Playwright, loopback only):
//   B1 live data (API == MCP read tools; the page follows state changes without reload)
//   B2 failure display (provider offline → UNKNOWN + PARTIAL; dashboard refresh failure → OUTDATED)
//   B3 security (127.0.0.1 per the OS, Host/Origin checks, GET only, no CORS, no secrets)
//   B4 zero payment side effects during a dashboard session
//   B6 rendering (main components present, screenshots)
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
    tr.add(S, "b3.http_checks", { listening: listen, checks, csp: ok.headers.get("content-security-policy") });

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
    tr.add(S, "b1.api_equals_mcp", { routes: pairs.map((p) => `${p[0]} == ${p[1]}`) });

    // ---------------------------------------------------------------- B6 + B4: browser session
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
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
    await page.goto(`${d.url}#/`);
    await page.getByTestId("rental-row").first().waitFor();
    assert.ok(await page.getByTestId("mock-banner").isVisible(), "MOCK banner on the list");
    assert.match((await page.getByTestId("mock-banner").textContent()) ?? "", /MOCK/);
    assert.equal(await page.getByTestId("rental-category").first().textContent(), "active");
    await shot("1-rentals");
    await page.getByTestId("rental-link").first().click();
    await page.getByTestId("tree").waitFor();
    await until("six nodes rendered", async () => ((await page.getByTestId("node").count()) === 6 ? true : null));
    const states = await page
      .getByTestId("node")
      .evaluateAll((ns) => ns.map((n) => [n.getAttribute("data-path"), n.getAttribute("data-state"), n.getAttribute("data-freshness")]));
    for (const [, st, fr] of states) assert.deepEqual([st, fr], ["ACTIVE", "LIVE"]);
    assert.ok(await page.getByTestId("mock-banner").isVisible(), "MOCK banner on the detail");
    assert.equal(await page.getByTestId("partial-banner").count(), 0);
    assert.equal(await page.getByTestId("settlement").first().textContent(), "Settled (MOCK, simulated)");
    assert.ok(await page.getByTestId("policy").isVisible());
    assert.ok(await page.getByTestId("payments").isVisible());
    assert.ok(await page.getByTestId("refund").isVisible());
    // Expand / collapse and node detail
    await page.locator('[data-path="event"] [data-testid=node-toggle]').click();
    assert.equal(await page.getByTestId("node").count(), 3, "collapsing 'event' hides its three children");
    await page.locator('[data-path="event"] [data-testid=node-toggle]').click();
    await page.locator('[data-path="event/livestream"]').click();
    assert.match((await page.getByTestId("node-detail").textContent()) ?? "", /Node: event\/livestream/);
    await shot("2-rental-tree-active");
    // B4: a dashboard session (≥ 3 poll cycles + manual refreshes) changes no payment-side state.
    await page.waitForTimeout(16_000); // let the 5 s poll run several times (observation window, not synchronization)
    await page.getByTestId("refresh").click();
    await page.getByTestId("refresh").click();
    const after = await sideEffectCounters(t, [m]);
    assert.deepEqual(after, before, "a dashboard session changed payment-side state");
    tr.add(S, "b4.zero_side_effects", { counters: after });
    assert.equal(maxInflight, 1, "polls never overlap");

    // ---------------------------------------------------------------- B2 provider offline
    await t.killPrimitive(victim.providerId);
    await until(
      "livestream shown UNKNOWN",
      async () => ((await page.locator('[data-path="event/livestream"]').getAttribute("data-state")) === "UNKNOWN" ? true : null),
      15_000,
    );
    assert.ok(await page.getByTestId("partial-banner").isVisible(), "PARTIAL banner");
    assert.notEqual(await page.locator('[data-path="event/livestream"]').getAttribute("data-freshness"), "LIVE");
    assert.doesNotMatch((await page.locator('[data-path="event/livestream"] [data-testid=node-state]').textContent()) ?? "", /^ACTIVE/);
    await shot("3-provider-offline-partial");
    await t.restorePrimitive(victim.providerId);
    await until(
      "livestream LIVE again",
      async () => ((await page.locator('[data-path="event/livestream"]').getAttribute("data-freshness")) === "LIVE" ? true : null),
      20_000,
    );

    // ---------------------------------------------------------------- B2 dashboard refresh failure → OUTDATED
    await page.route("**/api/**", (route) => route.abort());
    await page.getByTestId("outdated-banner").waitFor({ state: "visible", timeout: 12_000 });
    assert.match((await page.getByTestId("outdated-banner").textContent()) ?? "", /OUTDATED/);
    assert.equal(await page.locator("[data-testid=tree] .b-live").count(), 0, "nothing is shown as LIVE while outdated");
    assert.ok((await page.locator("[data-testid=tree] .b-outdated").count()) >= 6, "LIVE nodes are marked OUTDATED");
    assert.equal(await page.getByTestId("node").count(), 6, "last data kept");
    await shot("4-refresh-failed-outdated");
    await page.unroute("**/api/**");
    await page.getByTestId("outdated-banner").waitFor({ state: "hidden", timeout: 12_000 });
    gates["B2 failure display (offline → UNKNOWN + PARTIAL; refresh failure → OUTDATED, last data kept)"] = "PASS";

    // ---------------------------------------------------------------- B1 live update without reload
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
        return /releases 2\/2 done/.test(t2 ?? "") && /releases 3\/3 done/.test(t2 ?? "") ? true : null;
      },
      30_000,
    );
    await shot("5-after-release");
    gates["B1 live data (API == MCP tools; page follows activate → release without reload)"] = "PASS";
    gates["B4 zero payment side effects (dashboard session)"] = "PASS";
    gates["B6 rendering (Playwright: list, tree, MOCK banner, panels, expand/collapse, screenshots)"] = "PASS";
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
    gates["B3 security (127.0.0.1 per OS, Host/Origin 403, GET only, no CORS, CSP, no secrets)"] = "PASS";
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
