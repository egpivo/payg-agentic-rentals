// Local (Miniflare/workerd) layout of the role scripts (Task 015, design §2.1 bindings table, D-4(b),
// D-5(a)). Plain option objects in Miniflare's v4 shape (the CF-0 spike used the same shape through
// `convertV4MiniflareOptions`); no Cloudflare account, no remote bindings, no routes: every script is
// reachable only through the service bindings declared here. The wrangler files in
// `apps/cloudflare/wrangler/` are rendered from the same table (`wrangler-config.ts`) and a test
// keeps the two in sync.
//
// | script                | DO classes          | bindings                                                   |
// | payg-router           | none                | PROVIDER, COMPOSITE, DEVICE (fetch)                         |
// | payg-provider         | ProviderDO          | FACILITATOR (RPC), INTROSPECT_MASTER (secret)              |
// | payg-composite (CF-3) | CompositeDO         | ROUTER (fetch), FACILITATOR (RPC), COMPOSITE_SEAL_SECRET (secret) |
// | payg-device           | DeviceDO            | PROVIDER_INTERNAL (RPC, entrypoint ProviderInternal), INTROSPECT_MASTER |
// | payg-mock-facilitator | MockFacilitatorDO   | none                                                       |
//
// payg-composite and payg-router bind each other (a composite's components can be composites);
// workerd/Miniflare accepts the cycle (design R-9).
import { dirname } from "node:path";
import type { BuiltScript } from "./build.ts";

export const COMPATIBILITY_DATE = "2026-12-01";
export const COMPATIBILITY_FLAGS = ["nodejs_compat"];

/** One role script: its DO classes, service bindings and the names of its secret/var bindings. */
export interface RoleSpec {
  durableObjects: Record<string, string>;
  serviceBindings: Record<string, string | { name: string; entrypoint: string }>;
  secrets: string[];
  /** Plain vars that tune timing (alarms.ts); defaults apply when unset. */
  vars: string[];
}

const ALARM_VARS = ["RECONCILE_INTERVAL_MS", "IDLE_TTL_MS"];

/** The single source of the layout (Miniflare options and wrangler files are derived from it). */
export const ROLES: Record<string, RoleSpec> = {
  "payg-router": {
    durableObjects: {},
    serviceBindings: { PROVIDER: "payg-provider", COMPOSITE: "payg-composite", DEVICE: "payg-device" },
    secrets: [],
    vars: [],
  },
  "payg-provider": {
    durableObjects: { PROVIDER_DO: "ProviderDO" },
    serviceBindings: { FACILITATOR: "payg-mock-facilitator" },
    secrets: ["INTROSPECT_MASTER"],
    vars: ALARM_VARS,
  },
  "payg-composite": {
    durableObjects: { COMPOSITE_DO: "CompositeDO" },
    serviceBindings: { ROUTER: "payg-router", FACILITATOR: "payg-mock-facilitator" },
    secrets: ["COMPOSITE_SEAL_SECRET"],
    vars: ALARM_VARS,
  },
  "payg-device": {
    durableObjects: { DEVICE_DO: "DeviceDO" },
    serviceBindings: { PROVIDER_INTERNAL: { name: "payg-provider", entrypoint: "ProviderInternal" } },
    secrets: ["INTROSPECT_MASTER"],
    vars: [],
  },
  "payg-mock-facilitator": {
    durableObjects: { FACILITATOR_DO: "MockFacilitatorDO" },
    serviceBindings: {},
    secrets: [],
    vars: ["IDLE_TTL_MS"],
  },
};

export interface LayoutOptions {
  scripts: Record<string, BuiltScript>;
  /** Worker secret for the provider/device role (random per run; never committed or logged). */
  introspectMaster: string;
  /** Override the device's master (negative test: a device that holds another master). */
  deviceIntrospectMaster?: string;
  /** Worker secret for the composite role (random per run). Required when the composite runs. */
  compositeSealSecret?: string;
  /** Extra env vars for the provider script (negative tests: refused live/URL settings). */
  providerEnv?: Record<string, string>;
  /** Extra env vars for the composite script (negative tests). */
  compositeEnv?: Record<string, string>;
  /** Alarm timing vars for every DO script (tests use short intervals). */
  alarmVars?: { RECONCILE_INTERVAL_MS?: string; IDLE_TTL_MS?: string };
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

const durableObjects = (spec: RoleSpec) =>
  Object.fromEntries(Object.entries(spec.durableObjects).map(([b, className]) => [b, { className, useSQLite: true }]));

/** The role scripts. Test fixtures are appended by the caller. */
export function roleWorkers(o: LayoutOptions): Record<string, unknown>[] {
  const s = o.scripts;
  const secretValues: Record<string, string | undefined> = {
    INTROSPECT_MASTER: o.introspectMaster,
    COMPOSITE_SEAL_SECRET: o.compositeSealSecret,
  };
  const extraEnv: Record<string, Record<string, string> | undefined> = {
    "payg-provider": o.providerEnv,
    "payg-composite": o.compositeEnv,
  };
  return Object.entries(ROLES).map(([name, spec]) => {
    const bindings: Record<string, string> = {};
    for (const k of spec.secrets) {
      const v = name === "payg-device" && k === "INTROSPECT_MASTER" ? (o.deviceIntrospectMaster ?? o.introspectMaster) : secretValues[k];
      if (v !== undefined) bindings[k] = v;
    }
    for (const k of spec.vars) {
      const v = o.alarmVars?.[k as keyof NonNullable<LayoutOptions["alarmVars"]>];
      if (v !== undefined) bindings[k] = v;
    }
    Object.assign(bindings, extraEnv[name] ?? {});
    return {
      ...base(s[name], o.outboundService),
      ...(Object.keys(spec.durableObjects).length ? { durableObjects: durableObjects(spec) } : {}),
      ...(Object.keys(spec.serviceBindings).length ? { serviceBindings: spec.serviceBindings } : {}),
      ...(Object.keys(bindings).length ? { bindings } : {}),
    };
  });
}
