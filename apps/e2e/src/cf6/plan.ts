// Task 015 CF-6a: the persistent MOCK runtime plan.
//
// buildPlan() resolves EVERYTHING the persistent runtime (payg:serve) will start, before anything
// is started: every process, its exact environment (secrets excepted: introspection secrets are
// generated per start and only exist in the children's environments), every provider and
// composite config with its fixed loopback port and its database path in the runtime directory,
// the dashboard binding and the MCP profiles the plugin launcher will read. It writes nothing.
//
// The preflight (preflight.ts) inspects this plan through the same resolvers the services use
// (rental-mcp loadConfig, rental-server providerSettlementEndpoints/parseProviderConfig, composite
// parseCompositeConfig), and serve.ts starts exactly this plan. So what is checked is what runs.
//
// Layout of the runtime directory (PAYG_RUNTIME_DIR, outside the checkout, 0700, never served):
//   .payg-runtime                 marker (JSON, no secret) — reset refuses a directory without it
//   state/                        everything a reset removes
//     config/                     agent-paced copies of the example configs (holdSec only)
//     providers/<id>/             provider.json, provider.sqlite (+ -wal/-shm)
//     composites/<id>/            composite.json, composite.sqlite, .orchestration, secrets key (0600)
//     customers/{demo,readonly}/  MCP homes: secrets.json, payments.json, policy.json (0600)
//     evidence/                   facilitator-evidence.jsonl, network-guard.jsonl
//   logs/                         one append-only log per process (0600)
//   run/                          serve.json (lock: pid + start time of the running payg:serve)
//   archive/<timestamp>/          state/ directories moved aside by `payg:reset`
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { AGENT_HOLDS, PROFILE_NAMES, type ProfileName } from "../payg.ts";
import { ENTRY, GUARD, ROOT } from "../topology.ts";

export const DEPLOY_CONFIG = join(ROOT, "config/cf6/runtime.json");
export const PARENT_WATCH = join(ROOT, "apps/e2e/src/cf6/parent-watch.mjs");
export const DASHBOARD_ENTRY = join(ROOT, "apps/rental-mcp/src/dashboard/main.ts");
export const MARKER = ".payg-runtime";
/** The tunnel ingress names exactly this origin (docs/operations/cf6-tunnel-deployment-plan.md §3.2). */
export const INGRESS_DASHBOARD_PORT = 8790;

export interface RuntimeConfig {
  file: string;
  mode: "mock";
  topology: string;
  agentHolds: boolean;
  reconcileIntervalMs: number;
  ports: {
    dashboard: number;
    mockFacilitator: number;
    primitives: Record<string, { server: number; device: number }>;
    composites: Record<string, number>;
  };
}

export class RuntimeConfigError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const isPort = (n: unknown) => Number.isInteger(n) && (n as number) >= 1024 && (n as number) <= 65535;

/** Read and shape-check a runtime config (default: the deployment config, config/cf6/runtime.json). */
export function loadRuntimeConfig(file = DEPLOY_CONFIG): RuntimeConfig {
  let c: any;
  try {
    c = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new RuntimeConfigError("CF6_CONFIG_INVALID", `${file}: cannot read runtime config: ${(e as Error).message}`);
  }
  const bad = (m: string) => new RuntimeConfigError("CF6_CONFIG_INVALID", `${file}: ${m}`);
  if (!c || typeof c !== "object") throw bad("not an object");
  const allowed = new Set(["description", "mode", "topology", "agentHolds", "reconcileIntervalMs", "ports"]);
  for (const k of Object.keys(c)) if (!allowed.has(k)) throw bad(`unknown key ${k}`);
  // The mode is part of the file so a reviewer sees it; anything but "mock" is a live capability.
  if (c.mode !== "mock") throw new RuntimeConfigError("CF6_LIVE_SETTING_PRESENT", `${file}: mode must be "mock"`);
  if (typeof c.topology !== "string" || isAbsolute(c.topology)) throw bad("topology must be a repository-relative path");
  if (typeof c.agentHolds !== "boolean") throw bad("agentHolds must be a boolean");
  if (!Number.isInteger(c.reconcileIntervalMs) || c.reconcileIntervalMs < 100 || c.reconcileIntervalMs > 3_600_000)
    throw bad("reconcileIntervalMs must be an integer 100..3600000");
  const p = c.ports;
  if (!p || typeof p !== "object") throw bad("ports missing");
  if (!isPort(p.dashboard) || !isPort(p.mockFacilitator)) throw bad("ports.dashboard / ports.mockFacilitator must be 1024..65535");
  for (const [id, v] of Object.entries<any>(p.primitives ?? {}))
    if (!v || !isPort(v.server) || !isPort(v.device)) throw bad(`ports.primitives.${id} needs server and device ports 1024..65535`);
  for (const [id, v] of Object.entries<any>(p.composites ?? {})) if (!isPort(v)) throw bad(`ports.composites.${id} must be 1024..65535`);
  return { file, mode: "mock", topology: c.topology, agentHolds: c.agentHolds, reconcileIntervalMs: c.reconcileIntervalMs, ports: p };
}

export interface ProcPlan {
  role: string;
  entry: string;
  /** Exact environment of the child, except secrets (added at start, never in the plan). */
  env: Record<string, string>;
  args: string[];
  log: string;
}

export interface PrimitivePlan {
  providerId: string;
  source: string;
  configFile: string;
  config: any;
  url: string;
  deviceUrl: string;
  secretEnv: string;
}

export interface CompositePlan {
  providerId: string;
  source: string;
  configFile: string;
  config: any;
  url: string;
  secretEnv: string;
  proc: ProcPlan;
}

export interface ProfilePlan {
  name: ProfileName;
  capability: "reserve" | "readonly";
  home: string;
  /** The environment the plugin launcher (integrations/payg-rentals/bin/payg.mjs childEnv) gives the MCP. */
  mcpEnv: Record<string, string>;
}

export interface RuntimePlan {
  config: RuntimeConfig;
  runtimeDir: string;
  stateDir: string;
  logsDir: string;
  runDir: string;
  archiveDir: string;
  evidenceDir: string;
  guardLog: string;
  profileDir: string;
  /** Every fixed port with its owner. */
  ports: { role: string; port: number }[];
  topology: any;
  facilitator: ProcPlan & { url: string; port: number };
  settleEnv: Record<string, string>;
  providersUp: ProcPlan;
  primitives: PrimitivePlan[];
  composites: CompositePlan[];
  customerTarget: { providerId: string; url: string; payTo: string; resourceId: string };
  customerPolicy: Record<string, unknown>;
  dashboard: ProcPlan & { port: number; host: string; url: string };
  profiles: ProfilePlan[];
}

const readRepoJson = (f: string) => JSON.parse(readFileSync(resolve(ROOT, f), "utf8"));
const loop = (port: number) => `http://127.0.0.1:${port}`;

/**
 * Resolve the runtime plan. `runtimeDir` must be absolute (the preflight checks where it is and
 * its mode); `home` is the service user's home (profiles in <home>/.payg/profiles).
 */
export function buildPlan(opts: { config?: RuntimeConfig; runtimeDir: string; home?: string; path?: string }): RuntimePlan {
  const config = opts.config ?? loadRuntimeConfig();
  if (!isAbsolute(opts.runtimeDir)) throw new RuntimeConfigError("CF6_DATA_DIR_UNSAFE", "PAYG_RUNTIME_DIR must be an absolute path");
  const runtimeDir = resolve(opts.runtimeDir);
  const home = opts.home ?? homedir();
  const PATH = opts.path ?? process.env.PATH ?? "";
  const stateDir = join(runtimeDir, "state");
  const logsDir = join(runtimeDir, "logs");
  const evidenceDir = join(stateDir, "evidence");
  const guardLog = join(evidenceDir, "network-guard.jsonl");
  const guardImport = `--import ${pathToFileURL(GUARD).href}`;
  // Every child of payg:serve also exits when its parent dies (no orphan holds a fixed port).
  const childNodeOptions = `${guardImport} --import ${pathToFileURL(PARENT_WATCH).href}`;
  const guardEnv = (role: string) => ({ NODE_OPTIONS: childNodeOptions, PAYG_NET_GUARD_LOG: guardLog, PAYG_NET_GUARD_ROLE: role });
  const ports: { role: string; port: number }[] = [];
  const claim = (role: string, port: number) => {
    ports.push({ role, port });
    return port;
  };

  const topology = readRepoJson(config.topology);
  const facPort = claim("mock-facilitator", config.ports.mockFacilitator);
  const facUrl = loop(facPort);
  const settleEnv = {
    FACILITATOR_URL: facUrl,
    ALGOD_URL: facUrl,
    INDEXER_URL: facUrl,
    RECONCILE_INTERVAL_MS: String(config.reconcileIntervalMs),
  };
  const facilitator = {
    role: "mock-facilitator",
    entry: ENTRY.facilitator,
    env: {
      PATH,
      MOCK_FACILITATOR_PORT: String(facPort),
      MOCK_FACILITATOR_EVIDENCE: join(evidenceDir, "facilitator-evidence.jsonl"),
      MOCK_FACILITATOR_RESTORE: "1",
      ...guardEnv("mock-facilitator"),
    },
    args: [],
    log: join(logsDir, "mock-facilitator.log"),
    url: facUrl,
    port: facPort,
  };

  const holds = (c: any, kind: "primitive" | "composite") => {
    if (!config.agentHolds) return c;
    if (kind === "primitive") return { ...c, catalog: c.catalog.map((r: any) => ({ ...r, holdSec: AGENT_HOLDS.primitiveSec })) };
    const h = AGENT_HOLDS.compositeSec[c.providerId];
    return h ? { ...c, resources: c.resources.map((r: any) => ({ ...r, holdSec: h })) } : c;
  };

  const urlMap = new Map<string, string>();
  const primitives: PrimitivePlan[] = [];
  for (const f of topology.primitives as string[]) {
    const cfg = holds(readRepoJson(f), "primitive");
    const fixed = config.ports.primitives[cfg.providerId];
    if (!fixed) throw new RuntimeConfigError("CF6_CONFIG_INVALID", `${config.file}: no fixed ports for primitive ${cfg.providerId}`);
    claim(`${cfg.providerId}/server`, fixed.server);
    if (cfg.device) claim(`${cfg.providerId}/device`, fixed.device);
    urlMap.set(loop(cfg.port), loop(fixed.server));
    if (cfg.device) urlMap.set(loop(cfg.device.port), loop(fixed.device));
    const dir = join(stateDir, "providers", cfg.providerId);
    const run = {
      ...cfg,
      port: fixed.server,
      dbPath: join(dir, "provider.sqlite"),
      ...(cfg.device ? { device: { ...cfg.device, port: fixed.device } } : {}),
    };
    primitives.push({
      providerId: cfg.providerId,
      source: f,
      configFile: join(dir, "provider.json"),
      config: run,
      url: loop(fixed.server),
      deviceUrl: loop(fixed.device),
      secretEnv: cfg.introspectSecretEnv,
    });
  }
  const providersUp: ProcPlan = {
    role: "providers:up",
    entry: ENTRY.providersUp,
    env: { PATH, ...settleEnv, ...guardEnv("providers") },
    args: primitives.map((p) => p.configFile),
    log: join(logsDir, "providers.log"),
  };

  const composites: CompositePlan[] = [];
  for (const f of topology.composites as string[]) {
    const cfg = holds(readRepoJson(f), "composite");
    const port = config.ports.composites[cfg.providerId];
    if (!port) throw new RuntimeConfigError("CF6_CONFIG_INVALID", `${config.file}: no fixed port for composite ${cfg.providerId}`);
    claim(`composite:${cfg.providerId}`, port);
    const url = loop(port);
    urlMap.set(String(cfg.publicUrl).replace(/\/+$/, ""), url);
    const map = (u: string) => {
      const v = urlMap.get(u.replace(/\/+$/, ""));
      if (!v) throw new RuntimeConfigError("CF6_PROVIDER_NOT_MOCK", `${f}: component URL ${u} is not part of the topology`);
      return v;
    };
    const dir = join(stateDir, "composites", cfg.providerId);
    const run = {
      ...cfg,
      port,
      publicUrl: url,
      dbPath: join(dir, "composite.sqlite"),
      resources: cfg.resources.map((r: any) => ({
        ...r,
        components: r.components.map((c: any) => ({ ...c, providerUrl: map(c.providerUrl), accessUrl: map(c.accessUrl) })),
      })),
    };
    const configFile = join(dir, "composite.json");
    composites.push({
      providerId: cfg.providerId,
      source: f,
      configFile,
      config: run,
      url,
      secretEnv: cfg.introspectSecretEnv,
      proc: {
        role: `composite:${cfg.providerId}`,
        entry: ENTRY.composite,
        env: { PATH, COMPOSITE_CONFIG: configFile, ...settleEnv, ...guardEnv(cfg.providerId) },
        args: [],
        log: join(logsDir, `${cfg.providerId}.log`),
      },
    });
  }
  const target = composites.find((c) => c.providerId === topology.customer.composite);
  if (!target)
    throw new RuntimeConfigError("CF6_CONFIG_INVALID", `customer composite ${topology.customer.composite} is not in the topology`);
  const customerPolicy = {
    version: 1,
    ...topology.customer.policy,
    allowedProviders: [target.url],
    allowedRecipients: [target.config.payTo],
    allowedAssets: [{ network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe", asaId: "10458941" }],
    allowedNetworks: ["algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe"],
  };

  const profiles: ProfilePlan[] = PROFILE_NAMES.map((name) => {
    const homeDir = join(stateDir, "customers", name);
    const capability = name === "demo" ? "reserve" : "readonly";
    return {
      name,
      capability,
      home: homeDir,
      mcpEnv: {
        PATH,
        HOME: home,
        PAYG_PAYMENT_MODE: "mock",
        PAYG_PROVIDER_URL: target.url,
        PAYG_DEVICE_URL: target.url,
        PAYG_MCP_HOME: homeDir,
        PAYG_MCP_CAPABILITY: capability,
        NODE_OPTIONS: guardImport,
        PAYG_NET_GUARD_LOG: guardLog,
        PAYG_NET_GUARD_ROLE: `mcp:${name}`,
      },
    };
  });
  const demo = profiles.find((p) => p.name === "demo") as ProfilePlan;
  const dashPort = claim("dashboard", config.ports.dashboard);
  const dashboard = {
    role: "dashboard:demo",
    entry: DASHBOARD_ENTRY,
    env: {
      PATH,
      PAYG_PAYMENT_MODE: "mock",
      PAYG_PROVIDER_URL: target.url,
      PAYG_DEVICE_URL: target.url,
      PAYG_MCP_HOME: demo.home,
      PAYG_MCP_CAPABILITY: "reserve",
      PAYG_DASHBOARD_HOST: "127.0.0.1",
      PAYG_DASHBOARD_PORT: String(dashPort),
      ...guardEnv("dashboard:demo"),
    },
    args: [],
    log: join(logsDir, "dashboard.log"),
    port: dashPort,
    host: "127.0.0.1",
    url: `${loop(dashPort)}/`,
  };

  return {
    config,
    runtimeDir,
    stateDir,
    logsDir,
    runDir: join(runtimeDir, "run"),
    archiveDir: join(runtimeDir, "archive"),
    evidenceDir,
    guardLog,
    profileDir: join(home, ".payg", "profiles"),
    ports,
    topology,
    facilitator,
    settleEnv,
    providersUp,
    primitives,
    composites,
    customerTarget: {
      providerId: target.providerId,
      url: target.url,
      payTo: target.config.payTo,
      resourceId: topology.customer.resourceId,
    },
    customerPolicy,
    dashboard,
    profiles,
  };
}

/** Short label for reports: which config file is in use (the deployment one or another, e.g. a test config). */
export const configLabel = (c: RuntimeConfig) => (resolve(c.file) === DEPLOY_CONFIG ? "deployment" : `other (${basename(c.file)})`);
