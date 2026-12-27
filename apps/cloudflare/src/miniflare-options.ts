// Local (Miniflare/workerd) layout of the CF-2 scripts (Task 015, design §2.1 bindings table, D-4(b),
// D-5(a)). Plain option objects in Miniflare's v4 shape (the CF-0 spike used the same shape through
// `convertV4MiniflareOptions`); no Cloudflare account, no remote bindings, no routes: every script is
// reachable only through the service bindings declared here.
//
// | script                | DO classes          | bindings                                                   |
// | payg-router           | none                | PROVIDER (fetch), DEVICE (fetch)                           |
// | payg-provider         | ProviderDO          | FACILITATOR (RPC), INTROSPECT_MASTER (secret)              |
// | payg-device           | DeviceDO            | PROVIDER_INTERNAL (RPC, entrypoint ProviderInternal), INTROSPECT_MASTER |
// | payg-mock-facilitator | MockFacilitatorDO   | none                                                       |
import { dirname } from "node:path";
import type { BuiltScript } from "./build.ts";

export const COMPATIBILITY_DATE = "2026-12-01";
export const COMPATIBILITY_FLAGS = ["nodejs_compat"];

export interface LayoutOptions {
  scripts: Record<string, BuiltScript>;
  /** Worker secret for the provider/device role (random per run; never committed or logged). */
  introspectMaster: string;
  /** Override the device's master (negative test: a device that holds another master). */
  deviceIntrospectMaster?: string;
  /** Extra env vars for the provider script (negative tests: refused live/URL settings). */
  providerEnv?: Record<string, string>;
  /** Every outbound request that escapes a Worker lands here (tests record and refuse it). */
  outboundService: (req: Request) => Response | Promise<Response>;
}

const base = (s: BuiltScript, outboundService: LayoutOptions["outboundService"]) => ({
  name: s.name,
  modules: true,
  scriptPath: s.path,
  // workerd module names must stay inside the bundle root: the build output dir.
  modulesRoot: dirname(s.path),
  compatibilityDate: COMPATIBILITY_DATE,
  compatibilityFlags: COMPATIBILITY_FLAGS,
  outboundService,
});

/** The four CF-2 role scripts. Test fixtures are appended by the caller. */
export function roleWorkers(o: LayoutOptions): Record<string, unknown>[] {
  const s = o.scripts;
  return [
    {
      ...base(s["payg-router"], o.outboundService),
      serviceBindings: { PROVIDER: "payg-provider", DEVICE: "payg-device" },
    },
    {
      ...base(s["payg-provider"], o.outboundService),
      durableObjects: { PROVIDER_DO: { className: "ProviderDO", useSQLite: true } },
      serviceBindings: { FACILITATOR: "payg-mock-facilitator" },
      bindings: { INTROSPECT_MASTER: o.introspectMaster, ...(o.providerEnv ?? {}) },
    },
    {
      ...base(s["payg-device"], o.outboundService),
      durableObjects: { DEVICE_DO: { className: "DeviceDO", useSQLite: true } },
      serviceBindings: { PROVIDER_INTERNAL: { name: "payg-provider", entrypoint: "ProviderInternal" } },
      bindings: { INTROSPECT_MASTER: o.deviceIntrospectMaster ?? o.introspectMaster },
    },
    {
      ...base(s["payg-mock-facilitator"], o.outboundService),
      durableObjects: { FACILITATOR_DO: { className: "MockFacilitatorDO", useSQLite: true } },
    },
  ];
}
