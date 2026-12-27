// Node-side Miniflare harness for the CF-3 tests (Task 015, D-9(a): Miniflare's programmatic API from
// node:test). Builds the five role scripts plus the CF-3 test-only harness Worker into a private temp
// dir, starts them in workerd with in-memory DO storage and the bindings of `miniflare-options.ts`,
// and records every outbound request that escapes a Worker (each is refused with 599). Local only:
// no Cloudflare account, no deploy, no remote bindings. The Worker secrets (INTROSPECT_MASTER,
// COMPOSITE_SEAL_SECRET) are random per run and never written anywhere.
//
// It also carries the read-side helpers the D2 E2E needs: the Node E2E reads provider and composite
// SQLite files (apps/e2e/src/storyline.ts); here the same rows come from the test-build-only
// `dumpTables()` RPC of each DO (design §5.1).
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { privateTempDir } from "../../../rental-server/test/helpers.ts";
import { type BuiltScript, buildWorkers } from "../../src/build.ts";
import { canonicalUrl, tenantOf } from "../../src/identity.ts";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, type LayoutOptions, roleWorkers } from "../../src/miniflare-options.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

export const TENANT_A = tenantOf("https://stub-idp.payg.test/", "alice");
export const TENANT_B = tenantOf("https://stub-idp.payg.test/", "bob");

export interface Cf3Options {
  alarmVars?: LayoutOptions["alarmVars"];
  compositeEnv?: LayoutOptions["compositeEnv"];
  /** null: start payg-composite without COMPOSITE_SEAL_SECRET (negative test). */
  compositeSealSecret?: string | null;
}

let cached: Promise<Record<string, BuiltScript>> | null = null;
/** One test build per test process. */
export function cf3Scripts() {
  cached ??= buildWorkers({
    outDir: privateTempDir("payg-cf3-build-"),
    testBuild: true,
    extra: { "payg-cf3-harness": join(HERE, "cf3-harness-worker.ts") },
  });
  return cached;
}

export type Rows = Record<string, any>[];
export type Dump = Record<string, Rows>;

export async function startCf3(opts: Cf3Options = {}) {
  const scripts = await cf3Scripts();
  const outbound: string[] = [];
  const outboundService = (req: Request) => {
    outbound.push(req.url);
    return new Response("CF-3 test harness: outbound network refused", { status: 599 });
  };
  const h = scripts["payg-cf3-harness"];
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
          serviceBindings: {
            ROUTER: "payg-router",
            COMPOSITE: "payg-composite",
            FACILITATOR: "payg-mock-facilitator",
            PROVIDER_INTERNAL: { name: "payg-provider", entrypoint: "ProviderInternal" },
          },
        },
        ...roleWorkers({
          scripts,
          introspectMaster: randomBytes(32).toString("base64url"),
          compositeSealSecret:
            opts.compositeSealSecret === null ? undefined : (opts.compositeSealSecret ?? randomBytes(32).toString("base64url")),
          compositeEnv: opts.compositeEnv,
          alarmVars: opts.alarmVars,
          outboundService,
        }),
      ],
    } as any),
  );
  await mf.ready;
  const fetch = (url: string, init?: RequestInit) => mf.dispatchFetch(url, init as any) as unknown as Promise<Response>;
  const getJson = async (url: string) => (await (await fetch(url)).json()) as any;
  /** A request from a tenant-aware caller (through tenantConfinedFetch and the router). */
  const asTenant = (tenant: string, url: string, init: RequestInit = {}) =>
    fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), "x-harness-tenant": tenant } });
  const op = (kind: "provider" | "composite" | "facilitator", tenant: string, id: string, name: string, arg?: unknown) =>
    getJson(
      `http://harness/op?kind=${kind}&tenant=${tenant}&id=${id}&op=${name}${arg === undefined ? "" : `&arg=${encodeURIComponent(JSON.stringify(arg))}`}`,
    );
  return {
    mf,
    outbound,
    fetch,
    asTenant,
    op,
    evidence: (tenant: string) => getJson(`http://harness/evidence?tenant=${tenant}`),
    hold: (tenant: string, count = 1) => getJson(`http://harness/hold?tenant=${tenant}&count=${count}`),
    release: (tenant: string) => getJson(`http://harness/release?tenant=${tenant}`),
    dump: (kind: "provider" | "composite", tenant: string, id: string) => op(kind, tenant, id, "dumpTables") as Promise<Dump>,
    close: () => mf.dispose(),
  };
}

export type Cf3 = Awaited<ReturnType<typeof startCf3>>;

export const P = (tenant: string, id: string) => canonicalUrl(tenant, "p", id);
export const D = (tenant: string, id: string) => canonicalUrl(tenant, "d", id);

// The timeout is a budget of real elapsed time, so it is measured on the monotonic clock
// (performance.now()): a step of the host wall clock (seen on WSL2 hosts, where CLOCK_REALTIME is
// periodically stepped by about a second, sometimes by several) must not cut the wait short.
export async function until<T>(what: string, fn: () => T | Promise<T>, timeoutMs = 30_000, everyMs = 100): Promise<NonNullable<T>> {
  const end = performance.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as NonNullable<T>;
    } catch (e) {
      last = e;
    }
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/**
 * Wait until the wall clock reaches `deadlineMs` (an epoch-ms instant reported by a DO, e.g. its
 * idle deadline). workerd fires DO alarms on wall-clock time, so a wait for "this deadline has
 * passed" must be measured on the same clock: a monotonic sleep of the same nominal length ends
 * early when the host wall clock is stepped backwards. `capMs` bounds the real time spent.
 */
export async function untilWallClock(deadlineMs: number, capMs = 30_000, everyMs = 50): Promise<void> {
  const cap = performance.now() + capMs;
  while (Date.now() < deadlineMs) {
    if (performance.now() > cap) throw new Error(`wall clock did not reach ${deadlineMs} within ${capMs} ms`);
    await new Promise((r) => setTimeout(r, Math.min(everyMs, Math.max(1, deadlineMs - Date.now()))));
  }
}
