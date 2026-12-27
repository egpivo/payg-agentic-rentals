// Task 015 CF-6a: MOCK preflight refusal check (docs/operations/cf6-tunnel-deployment-plan.md §9.2).
//
// Runs before ANY process of the persistent runtime is started (payg:serve calls it first; the
// systemd unit and the WSL supervisor also run `payg:preflight` as ExecStartPre / before each
// start). It inspects the actual runtime configuration, i.e. the resolved RuntimePlan that serve.ts
// will start, plus the environment it is called with and the files on disk, and refuses (typed code,
// nothing started) if any live capability is present:
//
//   CF6_LIVE_SETTING_PRESENT   a live/TestNet setting in the environment, the runtime config or a profile
//   CF6_LIVE_ENDPOINT_PRESENT  a real facilitator / algod / indexer endpoint (non-loopback URL, known hosts)
//   CF6_SIGNER_NOT_MOCK        signer material in the environment, or the MCP / dashboard / launcher
//                              configuration would not resolve to the ephemeral MOCK signer
//   CF6_SETTLEMENT_NOT_MOCK    a provider or composite would not settle against the planned loopback mock facilitator
//   CF6_PROVIDER_NOT_MOCK      a provider or composite config is not one of the reviewed MOCK example configs,
//                              fails validation, or names a non-loopback / non-topology URL
//   CF6_KEYSTORE_PRESENT       a keystore file in the runtime directory, the profiles or the MCP homes
//   CF6_DATA_DIR_UNSAFE        runtime directory not absolute, inside the checkout, not 0700 / not owned, a
//                              symlink, foreign (non-empty without the marker), or holding group/other-accessible files
//   CF6_DASHBOARD_BINDING      dashboard not on 127.0.0.1, or (deployment config) not on port 8790
//   CF6_PORT_CONFLICT          two services share a fixed port
//   CF6_PORT_IN_USE            a fixed port is already taken (async check)
//   CF6_ALREADY_RUNNING        another payg:serve holds the runtime lock (async check)
//
// The services refuse live settings on their own as well (rental-mcp config.ts, rental-server
// settlement-endpoints.ts, dashboard main.ts); the preflight resolves the plan through those same
// functions so a refusal here is exactly what the service would decide, plus the deployment rules
// the services do not know (no ack present at all, no keystore anywhere, no foreign endpoint).
// No secret value is ever put into a report: details name variables and files only.

import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, type Stats, statSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { GATE_E1_ACK } from "@payg/rental-domain";
import { parseCompositeConfig } from "../../../composite-provider/src/config.ts";
import { loadConfig } from "../../../rental-mcp/src/config.ts";
import { findInstanceConflicts, type ProviderInstance, parseProviderConfig } from "../../../rental-server/src/provider-config.ts";
import {
  bindHost,
  isLoopbackUrl,
  providerSettlementEndpoints,
  settlementEndpoints,
} from "../../../rental-server/src/settlement-endpoints.ts";
import { ROOT } from "../topology.ts";
import { configLabel, INGRESS_DASHBOARD_PORT, MARKER, type RuntimePlan } from "./plan.ts";

export type RefusalCode =
  | "CF6_LIVE_SETTING_PRESENT"
  | "CF6_LIVE_ENDPOINT_PRESENT"
  | "CF6_SIGNER_NOT_MOCK"
  | "CF6_SETTLEMENT_NOT_MOCK"
  | "CF6_PROVIDER_NOT_MOCK"
  | "CF6_KEYSTORE_PRESENT"
  | "CF6_DATA_DIR_UNSAFE"
  | "CF6_DASHBOARD_BINDING"
  | "CF6_PORT_CONFLICT"
  | "CF6_PORT_IN_USE"
  | "CF6_ALREADY_RUNNING"
  | "CF6_CONFIG_INVALID";

export interface Refusal {
  code: RefusalCode;
  detail: string;
}

export interface PreflightReport {
  ok: boolean;
  mode: "MOCK";
  config: string;
  runtimeDir: string;
  checks: { id: string; ok: boolean }[];
  refusals: Refusal[];
}

/** Variables that select or unlock a live capability. Present and non-empty = refusal. */
export const LIVE_VARS = [
  "PAYG_LIVE_ACK",
  "PROVIDER_LIVE_SETTLEMENT",
  "PROVIDER_LIVE_ACK",
  "PAYG_KEYSTORE",
  "PAYG_UNLOCK_FD",
  "PAYG_UNLOCK_FIFO",
  "PAYG_PAYER_ADDRESS",
  "PAYG_ALGOD_URL",
  "PAYG_INDEXER_URL",
  "FACILITATOR_URL",
  "ALGOD_URL",
  "INDEXER_URL",
] as const;

/** Variable names that carry signing material or chain credentials. */
const SIGNER_VAR = /MNEMONIC|SEED|PRIVATE_?KEY|SECRET_?KEY|SIGNER|KMD|ALGOD_TOKEN|INDEXER_TOKEN|WALLET|PASSPHRASE|KEYSTORE/i;
/** Known real Algorand / explorer / node-provider hosts and network names. */
const LIVE_ENDPOINT = /algonode|nodely|purestake|algoexplorer|lora\.algokit|allo\.info|mainnet|testnet-api|testnet-idx|betanet/i;
const URL_IN = /\b(?:https?|wss?):\/\/[^\s"',;]+/gi;
/** Prefixes of variables that may point a PAYG process somewhere. */
const ENDPOINT_PREFIX = /^(PAYG_|PROVIDER_|FACILITATOR|ALGOD|INDEXER|ALGORAND|X402|MOCK_|COMPOSITE_)/;

const REVIEWED_PRIMITIVE = /^config\/providers\/[a-z0-9-]+\.example\.json$/;
const REVIEWED_COMPOSITE = /^config\/composites\/[a-z0-9-]+\.example\.json$/;
const REVIEWED_TOPOLOGY = /^config\/demo\/[a-z0-9-]+\.json$/;

/** A distinct, throwaway value standing in for an introspection secret (validation only; never used). */
const placeholderSecret = () => randomBytes(16).toString("hex");

const LAUNCHER = join(ROOT, "integrations/payg-rentals/bin/payg.mjs");

const inside = (child: string, parent: string) => {
  const r = relative(parent, child);
  return r === "" || (!r.startsWith("..") && !r.startsWith(sep) && r !== "..");
};
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** A JSON file that looks like an encrypted keystore (rental-mcp payments/keystore.ts format) or any key file. */
function looksLikeKeystore(file: string, name: string): boolean {
  if (/keystore/i.test(name) || /\.(keystore|mnemonic|seed)$/i.test(name)) return true;
  if (!name.endsWith(".json")) return false;
  try {
    if (statSync(file).size > 256 * 1024) return false;
    const t = readFileSync(file, "utf8");
    return /"kdf"\s*:/.test(t) && /scrypt/.test(t) && /"(ciphertext|ct|cipher)[A-Za-z0-9]*"\s*:/.test(t);
  } catch {
    return false;
  }
}

function walk(dir: string, visit: (path: string, name: string, st: Stats) => void, depth = 0) {
  if (depth > 8 || !existsSync(dir)) return;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const p = join(dir, n);
    let st: Stats;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    visit(p, n, st);
    if (st.isDirectory()) walk(p, visit, depth + 1);
  }
}

/** Synchronous checks: environment, plan, files. Never starts or contacts anything. */
export function preflightSync(plan: RuntimePlan, env: NodeJS.ProcessEnv = process.env, opts: { home?: string } = {}): PreflightReport {
  const refusals: Refusal[] = [];
  const checks: { id: string; ok: boolean }[] = [];
  const check = (id: string, fn: () => void) => {
    const before = refusals.length;
    try {
      fn();
    } catch (e) {
      refusals.push({ code: "CF6_CONFIG_INVALID", detail: `${id}: ${(e as Error).message}` });
    }
    checks.push({ id, ok: refusals.length === before });
  };
  const refuse = (code: RefusalCode, detail: string) => refusals.push({ code, detail });
  const home = opts.home ?? homedir();

  // 1. Live settings in the environment the runtime is started with.
  check("env.live-settings", () => {
    for (const k of LIVE_VARS) if ((env[k] ?? "").trim() !== "") refuse("CF6_LIVE_SETTING_PRESENT", `${k} is set`);
    const mode = env.PAYG_PAYMENT_MODE?.trim();
    if (mode !== undefined && mode !== "" && mode !== "mock") refuse("CF6_LIVE_SETTING_PRESENT", "PAYG_PAYMENT_MODE is not mock");
    for (const [k, v] of Object.entries(env))
      if (typeof v === "string" && (v.trim() === GATE_E1_ACK || /^gate-e1:/i.test(v.trim())))
        refuse("CF6_LIVE_SETTING_PRESENT", `${k} holds a Gate E1 acknowledgement`);
  });

  // 2. Real endpoints anywhere in the environment.
  check("env.live-endpoints", () => {
    for (const [k, v] of Object.entries(env)) {
      if (typeof v !== "string" || !v) continue;
      if (LIVE_ENDPOINT.test(v)) {
        refuse("CF6_LIVE_ENDPOINT_PRESENT", `${k} names a real Algorand network or node provider`);
        continue;
      }
      if (ENDPOINT_PREFIX.test(k))
        for (const u of v.match(URL_IN) ?? [])
          if (!isLoopbackUrl(u.replace(/^wss?:/i, "http:"))) refuse("CF6_LIVE_ENDPOINT_PRESENT", `${k} holds a non-loopback URL`);
    }
  });

  // 3. Signer backend: no signing material; the MCP, the dashboard and the launcher resolve to MOCK.
  check("signer.mock-only", () => {
    for (const k of Object.keys(env))
      if (SIGNER_VAR.test(k) && (env[k] ?? "").trim() !== "")
        refuse("CF6_SIGNER_NOT_MOCK", `${k} (signing material or chain credential) is set`);
    const resolveMcp = (what: string, e: Record<string, string>) => {
      try {
        const c = loadConfig(e);
        if (c.paymentMode !== "mock" || c.live !== undefined || c.payer !== null)
          refuse("CF6_SIGNER_NOT_MOCK", `${what} resolves to payment mode ${c.paymentMode}, not the ephemeral MOCK signer`);
        if (!c.home.startsWith(`${plan.stateDir}${sep}`))
          refuse("CF6_DATA_DIR_UNSAFE", `${what} MCP home is outside the runtime state directory`);
      } catch (err) {
        refuse(
          "CF6_SIGNER_NOT_MOCK",
          `${what} configuration is refused by rental-mcp: ${(err as { code?: string }).code ?? (err as Error).message}`,
        );
      }
    };
    for (const p of plan.profiles) resolveMcp(`MCP profile ${p.name}`, p.mcpEnv);
    resolveMcp("dashboard", plan.dashboard.env);
    // The plugin launcher builds the MCP environment itself; it must still pin MOCK and refuse other profiles.
    const src = readFileSync(LAUNCHER, "utf8");
    if (!src.includes('PAYG_PAYMENT_MODE: "mock"') || !src.includes('p.mode !== "mock"'))
      refuse("CF6_SIGNER_NOT_MOCK", "the plugin launcher no longer pins PAYG_PAYMENT_MODE=mock / refuses non-mock profiles");
    for (const pr of plan.composites)
      if (pr.config.settlement?.mode !== "mock") refuse("CF6_SIGNER_NOT_MOCK", `composite ${pr.providerId} settlement.mode is not mock`);
  });

  // 4. Settlement backend: every provider / composite settles against the planned loopback mock facilitator.
  check("settlement.mock-facilitator", () => {
    const fac = plan.facilitator.url;
    if (!isLoopbackUrl(fac)) refuse("CF6_SETTLEMENT_NOT_MOCK", "the mock facilitator URL is not loopback");
    if (plan.facilitator.env.MOCK_FACILITATOR_HOLD_SETTLE) refuse("CF6_SETTLEMENT_NOT_MOCK", "drill-only settle hold is enabled");
    const expect = (what: string, s: { mode: string; facilitatorUrl: string; algodUrl: string; indexerUrl: string }) => {
      if (s.mode !== "mock") refuse("CF6_SETTLEMENT_NOT_MOCK", `${what} resolves to ${s.mode} settlement`);
      for (const u of [s.facilitatorUrl, s.algodUrl, s.indexerUrl])
        if (u !== fac) refuse("CF6_SETTLEMENT_NOT_MOCK", `${what} would settle against something other than the planned mock facilitator`);
    };
    const providerChild = (p: (typeof plan.primitives)[number]) => ({ ...plan.providersUp.env, [p.secretEnv]: placeholderSecret() });
    for (const p of plan.primitives) {
      try {
        const e = providerChild(p);
        expect(`provider ${p.providerId}`, providerSettlementEndpoints(e));
        bindHost(e);
      } catch (err) {
        refuse("CF6_SETTLEMENT_NOT_MOCK", `provider ${p.providerId}: ${(err as { code?: string }).code ?? (err as Error).message}`);
      }
    }
    for (const c of plan.composites) {
      try {
        const e = { ...c.proc.env, [c.secretEnv]: placeholderSecret() };
        expect(`composite ${c.providerId}`, settlementEndpoints(e));
        bindHost(e);
      } catch (err) {
        refuse("CF6_SETTLEMENT_NOT_MOCK", `composite ${c.providerId}: ${(err as { code?: string }).code ?? (err as Error).message}`);
      }
    }
  });

  // 5. Provider configuration: only the reviewed MOCK example configs, valid, loopback, in-topology.
  check("providers.mock-examples", () => {
    if (!REVIEWED_TOPOLOGY.test(plan.config.topology)) refuse("CF6_PROVIDER_NOT_MOCK", "topology is not a reviewed config/demo file");
    const instances: ProviderInstance[] = [];
    const scan = (what: string, cfg: unknown) => {
      const t = JSON.stringify(cfg);
      if (/https:\/\/|algonode|nodely|mainnet|mnemonic|keystore|liveSettlement/i.test(t))
        refuse("CF6_PROVIDER_NOT_MOCK", `${what} contains a live endpoint or key reference`);
      for (const u of t.match(URL_IN) ?? []) if (!isLoopbackUrl(u)) refuse("CF6_PROVIDER_NOT_MOCK", `${what} names a non-loopback URL`);
    };
    for (const p of plan.primitives) {
      if (!REVIEWED_PRIMITIVE.test(p.source))
        refuse("CF6_PROVIDER_NOT_MOCK", `provider ${p.providerId} is not a reviewed config/providers/*.example.json`);
      scan(`provider ${p.providerId}`, p.config);
      try {
        instances.push(parseProviderConfig(p.config, { [p.secretEnv]: placeholderSecret() }, p.configFile, plan.stateDir));
      } catch (err) {
        refuse("CF6_PROVIDER_NOT_MOCK", `provider ${p.providerId}: ${(err as Error).message}`);
      }
    }
    const conflicts = findInstanceConflicts(instances);
    if (conflicts.length) refuse("CF6_PROVIDER_NOT_MOCK", `provider conflicts: ${conflicts.join("; ")}`);
    const known = new Set([...plan.primitives.flatMap((p) => [p.url, p.deviceUrl]), ...plan.composites.map((c) => c.url)]);
    for (const c of plan.composites) {
      if (!REVIEWED_COMPOSITE.test(c.source))
        refuse("CF6_PROVIDER_NOT_MOCK", `composite ${c.providerId} is not a reviewed config/composites/*.example.json`);
      scan(`composite ${c.providerId}`, c.config);
      try {
        parseCompositeConfig(c.config, { [c.secretEnv]: placeholderSecret() }, c.configFile, plan.stateDir);
      } catch (err) {
        refuse("CF6_PROVIDER_NOT_MOCK", `composite ${c.providerId}: ${(err as Error).message}`);
      }
      for (const r of c.config.resources ?? [])
        for (const comp of r.components ?? [])
          for (const u of [comp.providerUrl, comp.accessUrl])
            if (!known.has(String(u).replace(/\/+$/, "")))
              refuse("CF6_PROVIDER_NOT_MOCK", `composite ${c.providerId} names a component outside the topology`);
    }
    if (!isLoopbackUrl(plan.customerTarget.url)) refuse("CF6_PROVIDER_NOT_MOCK", "customer target is not loopback");
    // Profiles left by an earlier run (or another tool) must be MOCK too.
    if (existsSync(plan.profileDir))
      for (const n of readdirSync(plan.profileDir).filter((f) => f.endsWith(".json"))) {
        try {
          const p = JSON.parse(readFileSync(join(plan.profileDir, n), "utf8"));
          if (p?.mode !== "mock") refuse("CF6_LIVE_SETTING_PRESENT", `profile ${n} is not a MOCK profile`);
        } catch {
          refuse("CF6_CONFIG_INVALID", `profile ${n} is not valid JSON`);
        }
      }
  });

  // 6. No keystore anywhere the runtime or its MCPs look.
  check("keystore.absent", () => {
    const dirs = new Set([plan.runtimeDir, join(home, ".payg"), join(home, ".payg-rental"), ...plan.profiles.map((p) => p.home)]);
    for (const d of dirs)
      walk(d, (p, n, st) => {
        if (st.isFile() && looksLikeKeystore(p, n)) refuse("CF6_KEYSTORE_PRESENT", `keystore-like file ${p}`);
      });
  });

  // 7. The runtime directory: outside the checkout, private, ours.
  check("data-dir.safe", () => {
    const d = plan.runtimeDir;
    const r = real(d);
    if (inside(r, real(ROOT)) || inside(real(ROOT), r)) refuse("CF6_DATA_DIR_UNSAFE", "runtime directory overlaps the repository checkout");
    if (r === "/" || r === real(home)) refuse("CF6_DATA_DIR_UNSAFE", "runtime directory is / or the home directory");
    if (!existsSync(d)) return; // created 0700 by serve
    const st: Stats = lstatSync(d);
    if (st.isSymbolicLink() || !st.isDirectory()) return refuse("CF6_DATA_DIR_UNSAFE", "runtime directory is a symlink or not a directory");
    if (typeof process.getuid === "function" && st.uid !== process.getuid())
      refuse("CF6_DATA_DIR_UNSAFE", "runtime directory is not owned by this user");
    if ((st.mode & 0o077) !== 0) refuse("CF6_DATA_DIR_UNSAFE", `runtime directory mode is ${(st.mode & 0o777).toString(8)}, must be 700`);
    if (readdirSync(d).length > 0 && !existsSync(join(d, MARKER)))
      refuse("CF6_DATA_DIR_UNSAFE", `runtime directory is not empty and has no ${MARKER} marker (not a PAYG runtime directory)`);
    let wide = 0;
    walk(d, (_p, _n, s) => {
      if (s.isSymbolicLink()) wide++;
      else if ((s.mode & 0o077) !== 0) wide++;
    });
    if (wide)
      refuse("CF6_DATA_DIR_UNSAFE", `${wide} entr${wide === 1 ? "y is" : "ies are"} group/other-accessible or symlinks (chmod -R go-rwx)`);
  });

  // 8. Dashboard binding (the only origin the tunnel names).
  check("dashboard.binding", () => {
    if (plan.dashboard.host !== "127.0.0.1" || plan.dashboard.env.PAYG_DASHBOARD_HOST !== "127.0.0.1")
      refuse("CF6_DASHBOARD_BINDING", "dashboard host is not 127.0.0.1");
    const h = env.PAYG_DASHBOARD_HOST?.trim();
    if (h && h !== "127.0.0.1") refuse("CF6_DASHBOARD_BINDING", "PAYG_DASHBOARD_HOST is not 127.0.0.1");
    const p = env.PAYG_DASHBOARD_PORT?.trim();
    if (p && Number(p) !== plan.dashboard.port) refuse("CF6_DASHBOARD_BINDING", "PAYG_DASHBOARD_PORT differs from the runtime config");
    if (configLabel(plan.config) === "deployment" && plan.dashboard.port !== INGRESS_DASHBOARD_PORT)
      refuse("CF6_DASHBOARD_BINDING", `deployment dashboard port must be ${INGRESS_DASHBOARD_PORT} (the tunnel ingress origin)`);
  });

  // 9. Fixed ports are distinct.
  check("ports.distinct", () => {
    const seen = new Map<number, string>();
    for (const { role, port } of plan.ports) {
      if (seen.has(port)) refuse("CF6_PORT_CONFLICT", `port ${port} is planned for ${seen.get(port)} and ${role}`);
      seen.set(port, role);
    }
  });

  return { ok: refusals.length === 0, mode: "MOCK", config: configLabel(plan.config), runtimeDir: plan.runtimeDir, checks, refusals };
}

const portFree = (port: number) =>
  new Promise<boolean>((r) => {
    const s = createServer();
    s.once("error", () => r(false));
    s.listen(port, "127.0.0.1", () => s.close(() => r(true)));
  });

/** /proc/<pid>/stat field 22 (start time in clock ticks): identifies a process across pid reuse. */
export function procStartTime(pid: number): string | null {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, "utf8");
    return s.slice(s.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

/** The lock of a running payg:serve for this runtime directory, if its process is still the same one. */
export function liveLock(plan: RuntimePlan): { pid: number } | null {
  const f = join(plan.runDir, "serve.json");
  if (!existsSync(f)) return null;
  try {
    const l = JSON.parse(readFileSync(f, "utf8"));
    if (typeof l.pid === "number" && l.pid !== process.pid && procStartTime(l.pid) === l.startTime) return { pid: l.pid };
  } catch {
    /* unreadable lock: treated as stale */
  }
  return null;
}

/** Full preflight: the synchronous checks plus the lock and every fixed port. */
export async function preflight(
  plan: RuntimePlan,
  env: NodeJS.ProcessEnv = process.env,
  opts: { home?: string } = {},
): Promise<PreflightReport> {
  const r = preflightSync(plan, env, opts);
  const lock = liveLock(plan);
  if (lock) r.refusals.push({ code: "CF6_ALREADY_RUNNING", detail: `payg:serve pid ${lock.pid} holds the runtime lock` });
  r.checks.push({ id: "runtime.lock", ok: !lock });
  // A running `payg:up` (or another runtime) owns ~/.payg/profiles: starting would overwrite its profiles.
  let owner: number | null = null;
  if (!lock && existsSync(plan.profileDir))
    for (const n of readdirSync(plan.profileDir).filter((f) => f.endsWith(".json")))
      try {
        const pid = JSON.parse(readFileSync(join(plan.profileDir, n), "utf8")).pid;
        if (typeof pid === "number" && pid > 0 && pid !== process.pid && procStartTime(pid) !== null) owner = pid;
      } catch {
        /* reported by the synchronous checks */
      }
  if (owner !== null)
    r.refusals.push({
      code: "CF6_ALREADY_RUNNING",
      detail: `a running PAYG process (pid ${owner}) owns the profiles in ${plan.profileDir}`,
    });
  r.checks.push({ id: "profiles.unowned", ok: owner === null });
  let busy = 0;
  if (!lock)
    for (const { role, port } of plan.ports)
      if (!(await portFree(port))) {
        busy++;
        r.refusals.push({ code: "CF6_PORT_IN_USE", detail: `127.0.0.1:${port} (${role}) is already in use` });
      }
  r.checks.push({ id: "ports.free", ok: !lock && busy === 0 });
  r.ok = r.refusals.length === 0;
  return r;
}

/** Post-start check (§9.2): the dashboard must answer MOCK. Any other mode or no answer = refusal. */
export async function postCheck(
  dashboardUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; code?: string; detail: string }> {
  try {
    const u = new URL("/api/policy", dashboardUrl);
    const res = await fetchImpl(u, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) });
    const body = (await res.json()) as { ok?: boolean; mode?: string };
    if (res.status !== 200 || body.mode !== "MOCK" || body.ok !== true)
      return { ok: false, code: "CF6_MODE_NOT_MOCK", detail: `dashboard answered status ${res.status}, mode ${String(body.mode)}` };
    return { ok: true, detail: "dashboard answers mode MOCK" };
  } catch (e) {
    return { ok: false, code: "CF6_MODE_NOT_MOCK", detail: `no MOCK answer from the dashboard: ${(e as Error).name}` };
  }
}

/** Refusals that clear by themselves (a previous runtime still stopping). Everything else needs the owner. */
const TRANSIENT: ReadonlySet<RefusalCode> = new Set(["CF6_PORT_IN_USE", "CF6_ALREADY_RUNNING"]);

/**
 * Exit code for a refused preflight: 75 (EX_TEMPFAIL) when every refusal is transient, so a
 * supervisor may retry; 3 for any safety refusal, which a supervisor must NOT retry.
 */
export const refusalExitCode = (r: PreflightReport) => (r.refusals.length > 0 && r.refusals.every((x) => TRANSIENT.has(x.code)) ? 75 : 3);
