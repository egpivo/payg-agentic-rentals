// Node-side Miniflare harness for the CF-2 tests (Task 015, D-9(a): Miniflare's programmatic API from
// node:test). Builds the four role scripts plus the test-only harness Worker into a private temp dir,
// starts them in workerd with in-memory DO storage and the bindings of `miniflare-options.ts`, and
// records every outbound request that escapes a Worker (each is refused with 599). Local only: no
// Cloudflare account, no deploy, no remote bindings. The introspection master is random per run.
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { privateTempDir } from "../../../rental-server/test/helpers.ts";
import { type BuiltScript, buildWorkers } from "../../src/build.ts";
import { tenantOf } from "../../src/identity.ts";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, type LayoutOptions, roleWorkers } from "../../src/miniflare-options.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

export const TENANT_A = tenantOf("https://stub-idp.payg.test/", "alice");
export const TENANT_B = tenantOf("https://stub-idp.payg.test/", "bob");

export interface CfOptions {
  providerEnv?: LayoutOptions["providerEnv"];
  /** A device that holds a different INTROSPECT_MASTER (negative test). */
  foreignDeviceMaster?: boolean;
}

let cached: Promise<Record<string, BuiltScript>> | null = null;
/** One test build per test process. */
export function testScripts() {
  cached ??= buildWorkers({
    outDir: privateTempDir("payg-cf2-build-"),
    testBuild: true,
    extra: { "payg-test-harness": join(HERE, "harness-worker.ts") },
    nodeTestShim: join(HERE, "node-test-shim.ts"),
  });
  return cached;
}

export async function startCf(opts: CfOptions = {}) {
  const scripts = await testScripts();
  const outbound: string[] = [];
  const outboundService = (req: Request) => {
    outbound.push(req.url);
    return new Response("CF-2 test harness: outbound network refused", { status: 599 });
  };
  const introspectMaster = randomBytes(32).toString("base64url");
  const h = scripts["payg-test-harness"];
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
          durableObjects: { SQL_CONTRACT: { className: "SqlContractDO", useSQLite: true } },
          serviceBindings: {
            ROUTER: "payg-router",
            PROVIDER: "payg-provider",
            DEVICE: "payg-device",
            FACILITATOR: "payg-mock-facilitator",
            PROVIDER_INTERNAL: { name: "payg-provider", entrypoint: "ProviderInternal" },
          },
        },
        ...roleWorkers({
          scripts,
          introspectMaster,
          deviceIntrospectMaster: opts.foreignDeviceMaster ? randomBytes(32).toString("base64url") : undefined,
          providerEnv: opts.providerEnv,
          outboundService,
        }),
      ],
    } as any),
  );
  await mf.ready;
  const fetch = (url: string, init?: RequestInit) => mf.dispatchFetch(url, init as any) as unknown as Promise<Response>;
  /** A request from a tenant-aware caller (through tenantConfinedFetch and the router). */
  const asTenant = (tenant: string, url: string, init: RequestInit = {}) =>
    fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), "x-harness-tenant": tenant } });
  return { mf, scripts, outbound, fetch, asTenant, close: () => mf.dispose() };
}

export type Cf = Awaited<ReturnType<typeof startCf>>;
