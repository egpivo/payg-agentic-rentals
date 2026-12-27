// Node-side Miniflare harness for the CF-5 tests (Task 015, D-9(a)). The CF-4 topology (five role
// scripts, payg-mcp, the local stub IdP) plus payg-dashboard with its Static Assets, started in workerd
// with in-memory storage. Local only: no Cloudflare account, no deploy, no remote bindings, no
// listening socket (every request is dispatched in-process). Every Worker secret (INTROSPECT_MASTER,
// COMPOSITE_SEAL_SECRET, RENTER_SEAL_SECRET, STUB_IDP_SECRET, DASHBOARD_SESSION_SECRET) is random per
// run and kept in memory. Every outbound request that escapes a Worker is recorded and refused (599).
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { privateTempDir } from "../../../rental-server/test/helpers.ts";
import { type BuiltScript, buildDashboardWorker, buildMcpWorkers, buildWorkers } from "../../src/build.ts";
import { dashboardWorkers, LOCAL_DASHBOARD_ORIGIN } from "../../src/dashboard/dashboard-layout.ts";
import { mcpWorkers } from "../../src/mcp/mcp-layout.ts";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, roleWorkers } from "../../src/miniflare-options.ts";
import type { Dump } from "./cf3-harness.ts";
import { MCP } from "./cf4-harness.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const DASH = LOCAL_DASHBOARD_ORIGIN;
export { MCP };

let cached: Promise<{ scripts: Record<string, BuiltScript>; assetsDir: string }> | null = null;
/** One test build per test process. */
export function cf5Scripts() {
  cached ??= (async () => {
    const roles = await buildWorkers({ outDir: privateTempDir("payg-cf5-build-r-"), testBuild: true });
    const mcp = await buildMcpWorkers({
      outDir: privateTempDir("payg-cf5-build-m-"),
      testBuild: true,
      extra: { "payg-cf5-harness": join(HERE, "cf5-harness-worker.ts") },
    });
    const dash = await buildDashboardWorker({ outDir: privateTempDir("payg-cf5-build-d-"), testBuild: true });
    return { scripts: { ...roles, ...mcp, ...dash.scripts }, assetsDir: dash.assetsDir };
  })();
  return cached;
}

export interface Cf5Options {
  /** null: start payg-dashboard without DASHBOARD_SESSION_SECRET (negative test). */
  sessionSecret?: string | null;
  dashboardEnv?: Record<string, string>;
}

export async function startCf5(opts: Cf5Options = {}) {
  const { scripts, assetsDir } = await cf5Scripts();
  const outbound: string[] = [];
  const outboundService = (req: Request) => {
    outbound.push(req.url);
    return new Response("CF-5 test harness: outbound network refused", { status: 599 });
  };
  const secrets = {
    renterSeal: randomBytes(32).toString("base64url"),
    stubIdp: randomBytes(32).toString("base64url"),
    introspect: randomBytes(32).toString("base64url"),
    compositeSeal: randomBytes(32).toString("base64url"),
    session: opts.sessionSecret === null ? undefined : (opts.sessionSecret ?? randomBytes(32).toString("base64url")),
  };
  const h = scripts["payg-cf5-harness"];
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: h.name,
          modules: true,
          scriptPath: h.path,
          modulesRoot: dirname(h.path),
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: COMPATIBILITY_FLAGS,
          outboundService,
          durableObjects: { RENTER: { className: "RenterDO", scriptName: "payg-mcp", useSQLite: true } },
          serviceBindings: {
            MCP: "payg-mcp",
            IDP_WEB: "payg-stub-idp",
            DASHBOARD: "payg-dashboard",
            DASH_API: { name: "payg-mcp", entrypoint: "DashboardApi" },
            COMPOSITE: "payg-composite",
            FACILITATOR: "payg-mock-facilitator",
            PROVIDER_INTERNAL: { name: "payg-provider", entrypoint: "ProviderInternal" },
          },
        },
        ...dashboardWorkers({
          script: scripts["payg-dashboard"],
          assetsDir,
          sessionSecret: secrets.session,
          env: opts.dashboardEnv,
          outboundService,
        }),
        ...mcpWorkers({ scripts, renterSealSecret: secrets.renterSeal, stubIdpSecret: secrets.stubIdp, outboundService }),
        ...roleWorkers({
          scripts,
          introspectMaster: secrets.introspect,
          compositeSealSecret: secrets.compositeSeal,
          alarmVars: { RECONCILE_INTERVAL_MS: "500" },
          outboundService,
        }),
      ],
    } as any),
  );
  await mf.ready;
  const fetch = (url: string | URL, init?: RequestInit) => mf.dispatchFetch(String(url), init as any) as unknown as Promise<Response>;
  const getJson = async (url: string) => (await (await fetch(url)).json()) as any;
  const enc = (v: unknown) => encodeURIComponent(JSON.stringify(v));
  const qs = (args: unknown[]) => (args.length ? `&arg=${enc(args)}` : "");
  const op = (kind: "provider" | "composite", tenant: string, id: string, name: string, arg?: unknown) =>
    getJson(`http://harness/op?kind=${kind}&tenant=${tenant}&id=${id}&op=${name}${arg === undefined ? "" : `&arg=${enc(arg)}`}`);
  return {
    mf,
    outbound,
    fetch,
    /** Every Worker secret of this run (for the "no secret in any output" checks). */
    secretValues: Object.values(secrets).filter((s): s is string => typeof s === "string"),
    renter: (name: string, opName: string, ...args: unknown[]) =>
      getJson(`http://harness/renter?renter=${encodeURIComponent(name)}&op=${opName}${qs(args)}`),
    dashApi: (opName: string, ...args: unknown[]) => getJson(`http://harness/dash?op=${opName}${qs(args)}`),
    op,
    dump: (kind: "provider" | "composite", tenant: string, id: string) => op(kind, tenant, id, "dumpTables") as Promise<Dump>,
    evidence: (tenant: string) => getJson(`http://harness/evidence?tenant=${tenant}`),
    close: () => mf.dispose(),
  };
}

export type Cf5 = Awaited<ReturnType<typeof startCf5>>;

export interface CookieRecord {
  value: string;
  attrs: string;
}

/** The user's browser on the HTTP level: manual redirects, a cookie jar that keeps each Set-Cookie line. */
export class DashBrowser {
  readonly jar = new Map<string, CookieRecord>();
  readonly setCookies: string[] = [];
  constructor(private readonly cf: Cf5) {}

  cookieHeader(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v.value}`).join("; ");
  }

  async go(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.jar.size && !headers.has("cookie")) headers.set("cookie", this.cookieHeader());
    const res = await this.cf.fetch(url, { ...init, headers, redirect: "manual" });
    for (const c of (res.headers as any).getSetCookie?.() ?? []) {
      this.setCookies.push(String(c));
      const [pair, ...rest] = String(c).split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (/max-age=0\b/i.test(c) || value === "") this.jar.delete(name);
      else this.jar.set(name, { value, attrs: rest.join(";").trim() });
    }
    return res;
  }

  /**
   * Sign in to the dashboard: /login -> payg-mcp /authorize (the dashboard's consent page) -> stub IdP
   * (pick the user) -> payg-mcp /callback -> dashboard /callback (session cookie). Returns the last
   * dashboard response and the intermediate URLs.
   */
  async signIn(user: string, decision: "approve" | "deny" = "approve") {
    const start = await this.go(`${DASH}/login`);
    const authorize = start.headers.get("location");
    if (start.status !== 302 || !authorize) throw new Error(`login: ${start.status} ${await start.text()}`);
    const page = await this.go(authorize);
    const html = await page.text();
    if (page.status !== 200) throw new Error(`consent page: ${page.status} ${html.slice(0, 200)}`);
    const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
    if (!handle) throw new Error("consent page has no handle");
    const form = new URLSearchParams({
      handle: handle.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))),
      profile: /name="profile" value="dashboard"/.test(html) ? "dashboard" : "demo",
      decision,
    });
    const post = await this.go(`${MCP}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: MCP },
      body: form.toString(),
    });
    let loc = post.headers.get("location");
    if (post.status !== 302 || !loc) throw new Error(`consent post: ${post.status} ${await post.text()}`);
    if (decision === "approve") {
      const idp = new URL(loc);
      idp.searchParams.set("user", user);
      const signIn = await this.go(idp.toString());
      loc = signIn.headers.get("location");
      if (signIn.status !== 302 || !loc) throw new Error(`stub IdP: ${signIn.status} ${await signIn.text()}`);
      const cb = await this.go(loc);
      loc = cb.headers.get("location");
      if (cb.status !== 302 || !loc) throw new Error(`MCP callback: ${cb.status} ${await cb.text()}`);
    }
    const back = await this.go(loc);
    return { authorize: new URL(authorize), consentHtml: html, final: back, finalUrl: new URL(loc) };
  }

  session(): string | null {
    return this.jar.get("__Host-payg_session")?.value ?? null;
  }
}
