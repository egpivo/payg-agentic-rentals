// Task 010.2 (Gate D2): the local recursive topology as independent OS processes on 127.0.0.1.
//
//   mock facilitator (+ mock algod/indexer)                      apps/rental-mcp/src/runtime/mock-facilitator-main.ts
//   providers:up → venue, av, livestream, ads                    apps/rental-server/src/launch-providers.ts
//                  (each: rental-server + device-sim, own DB, payTo, secret)
//   Composite B  event-production (venue + av + livestream)      apps/composite-provider/src/main.ts
//   Composite A  media-campaign   (B + ads)                      apps/composite-provider/src/main.ts
//
// What comes from configuration: config/demo/d2-topology.json names the example provider and
// composite configs; every business field (resources, prices, payTo, roles, operations) is taken
// from those files unchanged. Per run, only ports (free loopback ports), DB paths (a private temp
// dir) and secrets (random, in the child's env, never argv) are assigned.
//
// Every process is started with NODE_OPTIONS="--import loopback-guard.mjs": each one blocks and
// records any non-loopback connect attempt in <dir>/network-guard.jsonl.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { osEnvironment } from "./os-inspect.ts";

export const ROOT = resolve(import.meta.dirname, "../../..");
export const NODE_ARGS = ["--no-warnings=ExperimentalWarning", "--import", "tsx"];
export const ENTRY = {
  facilitator: join(ROOT, "apps/rental-mcp/src/runtime/mock-facilitator-main.ts"),
  providersUp: join(ROOT, "apps/rental-server/src/launch-providers.ts"),
  server: join(ROOT, "apps/rental-server/src/main.ts"),
  composite: join(ROOT, "apps/composite-provider/src/main.ts"),
  mcp: join(ROOT, "apps/rental-mcp/src/main.ts"),
  journal: join(ROOT, "apps/rental-mcp/src/cli/journal-inspect.ts"),
} as const;
export const GUARD = join(ROOT, "apps/e2e/src/loopback-guard.mjs");
export const DEFAULT_TOPOLOGY = join(ROOT, "config/demo/d2-topology.json");

export interface TopologyFile {
  primitives: string[];
  composites: string[];
  customer: {
    composite: string;
    resourceId: string;
    durationSec: number;
    operations: string[];
    policy: { maxPerTx: string; maxPerSession: string; maxPerDay: string };
  };
  drills: { componentUnavailable: { providerId: string } };
  reconcileIntervalMs: number;
}

export async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const { port } = s.address() as { port: number };
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

export const isAlive = (pid: number | undefined) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Bounded condition polling (no fixed sleeps): resolves with the first truthy value of `fn`. */
export async function until<T>(what: string, fn: () => T | Promise<T>, timeoutMs = 30_000, everyMs = 50): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as NonNullable<T>;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}${last ? `: ${(last as Error).message}` : ""}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

export interface Proc {
  role: string;
  pid: number;
  lines: string[];
  waitFor(re: RegExp, timeoutMs?: number): Promise<string>;
  exited: Promise<void>;
  /** SIGTERM (or the given signal) and wait for exit. */
  stop(signal?: NodeJS.Signals): Promise<void>;
}

/** Spawn `node <NODE_ARGS> entry` with an explicit env (PATH + guard + given vars). Secrets only in env. */
export function spawnProc(role: string, entry: string, env: Record<string, string>, extraArgs: string[] = [], logFile?: string): Proc {
  const c: ChildProcess = spawn(process.execPath, [...NODE_ARGS, entry, ...extraArgs], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines: string[] = [];
  const waiters: { re: RegExp; resolve: (l: string) => void }[] = [];
  const check = () => {
    for (const w of [...waiters]) {
      const hit = lines.find((l) => w.re.test(l));
      if (hit) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(hit);
      }
    }
  };
  for (const s of [c.stdout!, c.stderr!])
    createInterface({ input: s }).on("line", (l) => {
      lines.push(l);
      if (logFile) writeFileSync(logFile, `${l}\n`, { flag: "a", mode: 0o600 });
      check();
    });
  let done = false;
  const exited = new Promise<void>((r) =>
    c.once("exit", () => {
      done = true;
      r();
    }),
  );
  return {
    role,
    pid: c.pid as number,
    lines,
    exited,
    waitFor: (re, timeoutMs = 60_000) =>
      new Promise<string>((resolveWait, reject) => {
        const t = setTimeout(() => reject(new Error(`${role}: timeout waiting for ${re}\n${lines.slice(-20).join("\n")}`)), timeoutMs);
        waiters.push({
          re,
          resolve: (l) => {
            clearTimeout(t);
            resolveWait(l);
          },
        });
        check();
        void exited.then(() =>
          setImmediate(() => {
            clearTimeout(t);
            reject(new Error(`${role} exited before ${re}:\n${lines.slice(-20).join("\n")}`));
          }),
        );
      }),
    stop: async (signal = "SIGTERM") => {
      if (!done) {
        c.kill(signal);
        await exited;
      }
    },
  };
}

export interface PrimitiveInfo {
  providerId: string;
  url: string;
  deviceUrl: string;
  payTo: string;
  dbPath: string;
  configFile: string;
  secretEnv: string;
  serverPid: number;
  devicePid: number;
}
export interface CompositeInfo {
  providerId: string;
  url: string;
  payTo: string;
  dbPath: string;
  orchestrationDb: string;
  configFile: string;
  resources: string[];
  proc: Proc;
}

const readJson = (f: string) => JSON.parse(readFileSync(resolve(ROOT, f), "utf8"));

export interface StartOptions {
  topologyFile?: string;
  /** Parent of the private run directory (default os.tmpdir()). */
  baseDir?: string;
  reconcileIntervalMs?: number;
  log?: (line: string) => void;
}

export type Topology = Awaited<ReturnType<typeof startTopology>>;

export async function startTopology(opts: StartOptions = {}) {
  const topo = readJson(opts.topologyFile ?? DEFAULT_TOPOLOGY) as TopologyFile;
  const dir = mkdtempSync(join(opts.baseDir ?? tmpdir(), "payg-d2-"));
  const logs = join(dir, "logs");
  mkdirSync(logs, { mode: 0o700 });
  const guardLog = join(dir, "network-guard.jsonl");
  writeFileSync(guardLog, "", { mode: 0o600 });
  const reconcileMs = String(opts.reconcileIntervalMs ?? topo.reconcileIntervalMs);
  const guardEnv = (role: string) => ({
    NODE_OPTIONS: `--import ${pathToFileURL(GUARD).href}`,
    PAYG_NET_GUARD_LOG: guardLog,
    PAYG_NET_GUARD_ROLE: role,
  });
  const say = opts.log ?? (() => {});
  const procs: Proc[] = [];
  const extra: Proc[] = []; // restored providers, customer MCPs are tracked by their owners
  let stopped = false;
  /** Every secret handed to a child (for the transcript leak check; never printed). */
  const secretValues: string[] = [];
  /** Which process owns which secret variable (for the env-isolation check). */
  const secretOwners: { name: string; value: string; owner: string }[] = [];

  const stopAll = async () => {
    if (stopped) return;
    stopped = true;
    // Outer to inner: A, B, primitives (providers:up stops its own children), extras, facilitator.
    for (const p of [...extra].reverse()) await p.stop().catch(() => undefined);
    for (const p of [...procs].reverse()) await p.stop().catch(() => undefined);
  };

  try {
    // 1. mock facilitator
    const fac = spawnProc(
      "mock-facilitator",
      ENTRY.facilitator,
      { MOCK_FACILITATOR_PORT: "0", MOCK_FACILITATOR_EVIDENCE: join(dir, "facilitator-evidence.jsonl"), ...guardEnv("mock-facilitator") },
      [],
      join(logs, "mock-facilitator.log"),
    );
    procs.push(fac);
    const facUrl = JSON.parse(await fac.waitFor(/"event":"mock_facilitator\.start"/)).url as string;
    const settleEnv = { FACILITATOR_URL: facUrl, ALGOD_URL: facUrl, INDEXER_URL: facUrl, RECONCILE_INTERVAL_MS: reconcileMs };
    say(`mock facilitator ${facUrl} (pid ${fac.pid})`);

    // 2. primitives: per-run config copies (fresh ports + private DB dir), launched by providers:up.
    const urlMap = new Map<string, string>(); // example URL → run URL
    const secrets: Record<string, string> = {};
    const primitives: PrimitiveInfo[] = [];
    for (const f of topo.primitives) {
      const cfg = readJson(f);
      const pdir = join(dir, cfg.providerId);
      mkdirSync(pdir, { mode: 0o700 });
      const port = await freePort();
      const devPort = await freePort();
      urlMap.set(`http://127.0.0.1:${cfg.port}`, `http://127.0.0.1:${port}`);
      if (cfg.device) urlMap.set(`http://127.0.0.1:${cfg.device.port}`, `http://127.0.0.1:${devPort}`);
      const run = {
        ...cfg,
        port,
        dbPath: join(pdir, "provider.sqlite"),
        ...(cfg.device ? { device: { ...cfg.device, port: devPort } } : {}),
      };
      const configFile = join(pdir, "provider.json");
      writeFileSync(configFile, JSON.stringify(run, null, 2), { mode: 0o600 });
      secrets[cfg.introspectSecretEnv] = randomBytes(24).toString("hex");
      secretValues.push(secrets[cfg.introspectSecretEnv]);
      secretOwners.push({ name: cfg.introspectSecretEnv, value: secrets[cfg.introspectSecretEnv], owner: cfg.providerId });
      primitives.push({
        providerId: cfg.providerId,
        url: `http://127.0.0.1:${port}`,
        deviceUrl: `http://127.0.0.1:${devPort}`,
        payTo: cfg.payTo,
        dbPath: run.dbPath,
        configFile,
        secretEnv: cfg.introspectSecretEnv,
        serverPid: 0,
        devicePid: 0,
      });
    }
    // providers:up hands its environment to each child; every child reads only the secret its own config names.
    const up = spawnProc(
      "providers:up",
      ENTRY.providersUp,
      { ...settleEnv, ...secrets, ...guardEnv("providers") },
      primitives.map((p) => p.configFile),
      join(logs, "providers.log"),
    );
    procs.push(up);
    const ready = JSON.parse(await up.waitFor(/"event":"providers\.ready"/)) as {
      instances: { providerId: string; pids: { server: number; device?: number } }[];
    };
    for (const i of ready.instances) {
      const p = primitives.find((x) => x.providerId === i.providerId)!;
      p.serverPid = i.pids.server;
      p.devicePid = i.pids.device ?? 0;
      say(`primitive ${p.providerId} ${p.url} device ${p.deviceUrl} (pids ${p.serverPid}/${p.devicePid})`);
    }

    // 3. composites, inner first (each discovers its components by URL).
    const composites: CompositeInfo[] = [];
    for (const f of topo.composites) {
      const cfg = readJson(f);
      const cdir = join(dir, cfg.providerId);
      mkdirSync(cdir, { mode: 0o700 });
      const port = await freePort();
      const url = `http://127.0.0.1:${port}`;
      urlMap.set(cfg.publicUrl.replace(/\/+$/, ""), url);
      const map = (u: string) => {
        const k = u.replace(/\/+$/, "");
        const v = urlMap.get(k);
        if (!v) throw new Error(`${f}: component URL ${u} is not part of the topology`);
        return v;
      };
      const run = {
        ...cfg,
        port,
        publicUrl: url,
        dbPath: join(cdir, "composite.sqlite"),
        resources: cfg.resources.map((r: any) => ({
          ...r,
          components: r.components.map((c: any) => ({ ...c, providerUrl: map(c.providerUrl), accessUrl: map(c.accessUrl) })),
        })),
      };
      const configFile = join(cdir, "composite.json");
      writeFileSync(configFile, JSON.stringify(run, null, 2), { mode: 0o600 });
      const compositeSecret = randomBytes(24).toString("hex");
      secretValues.push(compositeSecret);
      secretOwners.push({ name: cfg.introspectSecretEnv, value: compositeSecret, owner: cfg.providerId });
      const proc = spawnProc(
        `composite:${cfg.providerId}`,
        ENTRY.composite,
        { COMPOSITE_CONFIG: configFile, [cfg.introspectSecretEnv]: compositeSecret, ...settleEnv, ...guardEnv(cfg.providerId) },
        [],
        join(logs, `${cfg.providerId}.log`),
      );
      procs.push(proc);
      await proc.waitFor(/"event":"server\.start"/);
      composites.push({
        providerId: cfg.providerId,
        url,
        payTo: cfg.payTo,
        dbPath: run.dbPath,
        orchestrationDb: `${run.dbPath}.orchestration`,
        configFile,
        resources: cfg.resources.map((r: any) => r.resourceId),
        proc,
      });
      say(`composite ${cfg.providerId} ${url} (pid ${proc.pid})`);
    }
    const customerTarget = composites.find((c) => c.providerId === topo.customer.composite);
    if (!customerTarget) throw new Error(`customer composite ${topo.customer.composite} is not in the topology`);

    return {
      topo,
      dir,
      logs,
      guardLog,
      facUrl,
      fac,
      providersUp: up,
      primitives,
      composites,
      customerTarget,
      guardEnv,
      settleEnv,
      secretValues,
      secretOwners,
      /** Every topology process (pid → role) that should be running now. */
      pids(): { role: string; pid: number }[] {
        return [
          { role: "mock-facilitator", pid: fac.pid },
          { role: "providers:up", pid: up.pid },
          ...primitives.flatMap((p) => [
            { role: `${p.providerId}/server`, pid: p.serverPid },
            ...(p.devicePid ? [{ role: `${p.providerId}/device`, pid: p.devicePid }] : []),
          ]),
          ...composites.map((c) => ({ role: `composite:${c.providerId}`, pid: c.proc.pid })),
        ];
      },
      /** Drill: SIGKILL a primitive's rental-server (its device-sim and DB stay). */
      async killPrimitive(providerId: string) {
        const p = primitives.find((x) => x.providerId === providerId);
        if (!p) throw new Error(`unknown primitive ${providerId}`);
        process.kill(p.serverPid, "SIGKILL");
        await until(`${providerId} server exit`, () => !isAlive(p.serverPid), 10_000);
      },
      /** Drill: restart a primitive's rental-server on the same config, DB and secret. */
      async restorePrimitive(providerId: string) {
        const p = primitives.find((x) => x.providerId === providerId)!;
        const proc = spawnProc(
          `${providerId}/server(restored)`,
          ENTRY.server,
          { PROVIDER_CONFIG: p.configFile, [p.secretEnv]: secrets[p.secretEnv], ...settleEnv, ...guardEnv(`${providerId}-restored`) },
          [],
          join(logs, `${providerId}-restored.log`),
        );
        extra.push(proc);
        await proc.waitFor(/"event":"server\.start"/);
        p.serverPid = proc.pid;
        return proc;
      },
      /** A customer MCP home (renter identity) with an owner-written spending policy for `providerUrl`. */
      customerHome(name: string, providerUrl: string) {
        const home = join(dir, "customers", name);
        mkdirSync(dirname(home), { recursive: true, mode: 0o700 });
        mkdirSync(home, { mode: 0o700 });
        writeFileSync(
          join(home, "policy.json"),
          JSON.stringify({
            version: 1,
            ...topo.customer.policy,
            allowedProviders: [providerUrl],
            allowedRecipients: [customerTarget.payTo],
            allowedAssets: [{ network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe", asaId: "10458941" }],
            allowedNetworks: ["algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe"],
          }),
          { mode: 0o600 },
        );
        return home;
      },
      stop: stopAll,
      /** Stop everything, then remove the private run directory. */
      async teardown() {
        await stopAll();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (e) {
    await stopAll();
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

/**
 * Task 010.2 review P1: read the REAL environment of a running process (OS, not self-report) and
 * check it holds no secret except the one `owner` is entitled to. Throws if the OS cannot be asked.
 */
export function envIsolation(
  secretOwners: { name: string; value: string; owner: string }[],
  pid: number,
  owner: string | null,
): {
  pid: number;
  owner: string | null;
  method: string;
  ownSecretPresent: boolean | null;
  foreignSecretNames: string[];
  foreignSecretValues: number;
} {
  const { method, raw } = osEnvironment(pid);
  const foreign = secretOwners.filter((s) => s.owner !== owner);
  const own = secretOwners.find((s) => s.owner === owner);
  return {
    pid,
    owner,
    method,
    ownSecretPresent: own ? raw.includes(`${own.name}=`) : null,
    foreignSecretNames: foreign.filter((s) => raw.includes(`${s.name}=`)).map((s) => s.name),
    foreignSecretValues: foreign.filter((s) => raw.includes(s.value)).length,
  };
}
