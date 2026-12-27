// Task 015 CF-6a: start the persistent MOCK runtime from a RuntimePlan (plan.ts).
//
// Same processes, entry points and MOCK settings as `payg:up` (topology.ts + payg.ts), with the
// differences the Demo/Staging host needs (docs/operations/cf6-tunnel-deployment-plan.md §7.2):
//   - a fixed runtime directory instead of mkdtemp, kept on stop (only `payg:reset` removes state);
//   - fixed loopback ports, so provider URLs, and the MCP homes bound to them, survive restarts;
//   - the mock facilitator rebuilds its MOCK ledger from its evidence file on start;
//   - umask 077: every file the runtime or its children create is private to the service user;
//   - children carry parent-watch.mjs: they stop themselves if payg:serve is killed;
//   - a lock (run/serve.json, pid + /proc start time) so two runtimes never share one directory;
//   - a monitor: if any child dies, the whole runtime stops with exit 1 and the supervisor
//     (systemd Restart=on-failure or deploy/cf6/payg-supervise.sh) starts it again;
//   - the §9.2 post-check: the dashboard must answer mode MOCK, or everything is stopped.
// The caller must run the preflight (preflight.ts) first; serve-main.ts does.
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SecretsStore } from "../../../rental-mcp/src/secrets-store.ts";
import type { Profile, ProfileName } from "../payg.ts";
import { isAlive, type Proc, ROOT, spawnProc, until } from "../topology.ts";
import { MARKER, type ProcPlan, type RuntimePlan } from "./plan.ts";
import { postCheck, procStartTime } from "./preflight.ts";

export interface Persistent {
  plan: RuntimePlan;
  dashboardUrl: string;
  profileFiles: Record<ProfileName, string>;
  /** pid → role of every runtime process that must be alive. */
  pids(): { role: string; pid: number }[];
  /** Stop every process, remove the profiles and the lock. State stays. */
  stop(): Promise<void>;
}

export class ServeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const LOG_ROTATE_BYTES = 10 * 1024 * 1024;

const privateDir = (d: string) => {
  mkdirSync(d, { recursive: true, mode: 0o700 });
  chmodSync(d, 0o700);
};
const privateFile = (f: string, body: string) => {
  writeFileSync(f, body, { mode: 0o600 });
  chmodSync(f, 0o600);
};

/** Create the runtime layout (idempotent). A new directory gets the marker; an existing one keeps it. */
export function initRuntimeDir(plan: RuntimePlan) {
  privateDir(plan.runtimeDir);
  const marker = join(plan.runtimeDir, MARKER);
  if (!existsSync(marker))
    privateFile(
      marker,
      `${JSON.stringify({ kind: "payg-cf6-runtime", mode: "MOCK", createdAt: new Date().toISOString(), note: "PAYG MOCK demo state. Never served. Reset with npm run payg:reset." }, null, 2)}\n`,
    );
  for (const d of [plan.stateDir, plan.logsDir, plan.runDir, plan.evidenceDir, join(plan.stateDir, "customers")]) privateDir(d);
  for (const p of plan.primitives) privateDir(dirname(p.configFile));
  for (const c of plan.composites) privateDir(dirname(c.configFile));
  for (const p of plan.profiles) privateDir(p.home);
  if (!existsSync(plan.guardLog)) privateFile(plan.guardLog, "");
}

/** Keep logs bounded: a log over 10 MiB is moved to <name>.1 (one generation) at start. */
function rotateLogs(plan: RuntimePlan) {
  const logs = [
    plan.facilitator.log,
    plan.providersUp.log,
    ...plan.composites.map((c) => c.proc.log),
    plan.dashboard.log,
    join(plan.logsDir, "serve.log"),
  ];
  for (const l of logs)
    if (existsSync(l) && statSync(l).size > LOG_ROTATE_BYTES) {
      rmSync(`${l}.1`, { force: true });
      renameSync(l, `${l}.1`);
    }
}

function acquireLock(plan: RuntimePlan) {
  const f = join(plan.runDir, "serve.json");
  rmSync(f, { force: true }); // the preflight has established that any existing lock is stale
  let fd: number;
  try {
    fd = openSync(f, "wx", 0o600);
  } catch {
    throw new ServeError("CF6_ALREADY_RUNNING", "another payg:serve took the runtime lock");
  }
  writeFileSync(
    fd,
    `${JSON.stringify({ pid: process.pid, startTime: procStartTime(process.pid), startedAt: new Date().toISOString() })}\n`,
  );
  closeSync(fd);
  return () => {
    try {
      if (JSON.parse(readFileSync(f, "utf8")).pid === process.pid) rmSync(f, { force: true });
    } catch {
      /* already gone */
    }
  };
}

const spawnPlanned = (p: ProcPlan, secrets: Record<string, string> = {}): Proc =>
  spawnProc(p.role, p.entry, { ...p.env, ...secrets }, p.args, p.log);

export async function startPersistent(
  plan: RuntimePlan,
  opts: { log?: (l: string) => void; onChildExit?: (role: string, pid: number) => void; healthEveryMs?: number } = {},
): Promise<Persistent> {
  const say = opts.log ?? (() => {});
  process.umask(0o077);
  initRuntimeDir(plan);
  const releaseLock = acquireLock(plan);
  rotateLogs(plan);
  const procs: Proc[] = [];
  const written: string[] = [];
  let devicePids: { role: string; pid: number }[] = [];
  let stopping = false;
  let monitor: NodeJS.Timeout | undefined;

  const stop = async () => {
    if (stopping) return;
    stopping = true;
    if (monitor) clearInterval(monitor);
    for (const f of written) {
      try {
        if (JSON.parse(readFileSync(f, "utf8")).pid === process.pid) rmSync(f, { force: true });
      } catch {
        /* already gone */
      }
    }
    // Outer to inner: dashboard, composites (A then B), providers:up (stops its children), facilitator.
    // A stopped (SIGSTOP) or hung child must not block the stop: SIGCONT first, SIGKILL after 15 s.
    for (const p of [...procs].reverse()) {
      try {
        process.kill(p.pid, "SIGCONT");
      } catch {
        /* already gone */
      }
      const done = await Promise.race([
        p.stop().then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((r) => setTimeout(() => r(false), 15_000).unref()),
      ]);
      if (!done) await p.stop("SIGKILL").catch(() => undefined);
    }
    releaseLock();
  };

  const pids = () => [...procs.map((p) => ({ role: p.role, pid: p.pid })), ...devicePids];

  try {
    for (const p of plan.primitives) privateFile(p.configFile, JSON.stringify(p.config, null, 2));
    for (const c of plan.composites) privateFile(c.configFile, JSON.stringify(c.config, null, 2));

    const fac = spawnPlanned(plan.facilitator);
    procs.push(fac);
    const facStart = JSON.parse(await fac.waitFor(/"event":"mock_facilitator\.start"/));
    if (facStart.url !== plan.facilitator.url)
      throw new ServeError("CF6_SETTLEMENT_NOT_MOCK", "mock facilitator is not on its planned port");
    say(`mock facilitator ${facStart.url} (pid ${fac.pid}; restored ${facStart.restored?.settlements ?? 0} MOCK settlements)`);

    // Introspection secrets: random per start, only in the owning child's environment (never on disk,
    // never in argv). They authenticate live calls only, so nothing persisted depends on them.
    const secrets: Record<string, string> = {};
    for (const p of plan.primitives) secrets[p.secretEnv] = randomBytes(24).toString("hex");
    const up = spawnPlanned(plan.providersUp, secrets);
    procs.push(up);
    const ready = JSON.parse(await up.waitFor(/"event":"providers\.ready"/)) as {
      instances: { providerId: string; port: number; pids: { server: number; device?: number } }[];
    };
    devicePids = ready.instances.flatMap((i) => [
      { role: `${i.providerId}/server`, pid: i.pids.server },
      ...(i.pids.device ? [{ role: `${i.providerId}/device`, pid: i.pids.device }] : []),
    ]);
    for (const i of ready.instances) say(`primitive ${i.providerId} http://127.0.0.1:${i.port}`);

    for (const c of plan.composites) {
      const proc = spawnPlanned(c.proc, { [c.secretEnv]: randomBytes(24).toString("hex") });
      procs.push(proc);
      await proc.waitFor(/"event":"server\.start"/);
      say(`composite ${c.providerId} ${c.url} (pid ${proc.pid})`);
    }

    // MCP homes: kept across restarts. The policy is rewritten on each start (same content: fixed ports).
    for (const p of plan.profiles) {
      privateFile(join(p.home, "policy.json"), JSON.stringify(plan.customerPolicy));
      privateFile(
        join(p.home, "DEMO_POLICY.txt"),
        "policy.json in this directory is a DEMO/MOCK spending policy written by `npm run payg:serve`.\n" +
          "It only allows simulated (MOCK) payments to the local demo composite. Do not reuse it for any real payment.\n",
      );
      // Creates the renter identity on first start; afterwards only verifies its provider binding.
      await new SecretsStore(p.home, plan.customerTarget.url).read();
    }

    const dash = spawnPlanned(plan.dashboard);
    procs.push(dash);
    const dashLine = JSON.parse((await dash.waitFor(/"event":"dashboard\.ready"/)).replace(/^[^{]*/, ""));
    if (dashLine.url !== plan.dashboard.url) throw new ServeError("CF6_DASHBOARD_BINDING", "dashboard is not on its planned port");
    const pc = await postCheck(plan.dashboard.url);
    if (!pc.ok) throw new ServeError(pc.code ?? "CF6_MODE_NOT_MOCK", pc.detail);
    say(`dashboard ${plan.dashboard.url} (pid ${dash.pid}; ${pc.detail})`);

    privateDir(plan.profileDir);
    chmodSync(join(plan.profileDir, ".."), 0o700);
    const profileFiles = {} as Record<ProfileName, string>;
    const g = plan.profiles[0].mcpEnv;
    for (const p of plan.profiles) {
      const prof: Profile = {
        version: 1,
        name: p.name,
        mode: "mock",
        capability: p.capability,
        description:
          p.name === "demo"
            ? "DEMO/MOCK: full rental lifecycle with simulated payments on the persistent local runtime"
            : "DEMO/MOCK: inspect only; cannot reserve, activate, operate or release",
        repoRoot: ROOT,
        providerUrl: plan.customerTarget.url,
        deviceUrl: plan.customerTarget.url,
        home: p.home,
        dashboardUrl: p.name === "demo" ? plan.dashboard.url : null,
        pid: process.pid,
        createdAt: new Date().toISOString(),
        netGuard: { nodeOptions: g.NODE_OPTIONS, log: g.PAYG_NET_GUARD_LOG },
      };
      const f = join(plan.profileDir, `${p.name}.json`);
      privateFile(f, `${JSON.stringify(prof, null, 2)}\n`);
      written.push(f);
      profileFiles[p.name] = f;
    }

    // Liveness: a dead child, or the dashboard not answering MOCK on 3 consecutive health checks
    // (a hung process), stops the whole runtime (exit 1) so the supervisor restarts it.
    let tick = 0;
    let unhealthy = 0;
    let checking = false;
    const healthEvery = Math.max(1, Math.round((opts.healthEveryMs ?? 20_000) / 1_000));
    monitor = setInterval(() => {
      if (stopping) return;
      const dead = pids().find((p) => !isAlive(p.pid));
      if (dead) return opts.onChildExit?.(dead.role, dead.pid);
      if (++tick % healthEvery !== 0 || checking) return;
      checking = true;
      void postCheck(plan.dashboard.url)
        .then((h) => {
          unhealthy = h.ok ? 0 : unhealthy + 1;
          if (unhealthy >= 3 && !stopping) opts.onChildExit?.("dashboard:unhealthy", dash.pid);
        })
        .finally(() => {
          checking = false;
        });
    }, 1_000);
    monitor.unref();

    return { plan, dashboardUrl: plan.dashboard.url, profileFiles, pids, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}

/** Wait until none of `pids` is alive (used after stop and in tests). */
export const allGone = (pids: number[], timeoutMs = 15_000) =>
  until("processes gone", () => pids.every((p) => !isAlive(p)), timeoutMs, 100);
