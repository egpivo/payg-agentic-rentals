// Minimal local launcher for several provider instances (Task 007.2, Gate C2).
//   npm run providers:up -- config/providers/a.json config/providers/b.json ...
// 1. Loads and validates every config and runs the conflict check; aborts (exit 1) on any conflict.
// 2. For each instance spawns rental-server main.ts and (if `device` is configured) device-sim
//    main.ts as SEPARATE OS processes, selected only by PROVIDER_CONFIG=<file>.
// Secrets (Task 010.2 review P1): a child does NOT inherit this process's environment. It gets
// only the common, non-secret settings in COMMON_ENV (plus PROVIDER_CONFIG) and its OWN secret
// variable (the one its config names). Another provider's secret never reaches it. Secrets are
// never put in argv and never logged here.
// Child output is forwarded line by line, tagged with providerId and role. When every child has
// reported it is listening, one `providers.ready` line is printed. SIGINT/SIGTERM stop all
// children and wait for them to exit. If a child exits on its own, the others keep running.
import { type ChildProcess, spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { findInstanceConflicts, loadProviderConfig, type ProviderInstance } from "./provider-config.ts";

const ROOT = resolve(import.meta.dirname, "../../..");
const ENTRY = {
  server: resolve(ROOT, "apps/rental-server/src/main.ts"),
  device: resolve(ROOT, "apps/device-sim/src/main.ts"),
} as const;
type Role = keyof typeof ENTRY;

/** Non-secret settings a provider child may need. Anything else (other providers' secrets, keys) is withheld. */
const COMMON_ENV = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "TZ",
  "NODE_OPTIONS",
  "FACILITATOR_URL",
  "ALGOD_URL",
  "INDEXER_URL",
  "RECONCILE_INTERVAL_MS",
  "BIND_HOST",
  "PROVIDER_LIVE_SETTLEMENT",
  "PAYG_NET_GUARD_LOG",
  "PAYG_NET_GUARD_ROLE",
] as const;

/** The exact environment of one provider child: common settings + its own secret + its config path. */
function childEnv(parent: NodeJS.ProcessEnv, inst: ProviderInstance): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of COMMON_ENV) if (parent[k] !== undefined) env[k] = parent[k] as string;
  env[inst.introspectSecretEnv] = inst.introspectSecret;
  env.PROVIDER_CONFIG = inst.source;
  return env;
}

const out = (event: string, fields: Record<string, unknown> = {}) =>
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`);

/** A child is ready when it prints its listening line (rental-server: server.start; device-sim: "listening on"). */
const isReadyLine = (role: Role, line: string) =>
  role === "server" ? line.includes('"event":"server.start"') : line.includes("listening on");

function main() {
  const files = process.argv.slice(2);
  let instances: ProviderInstance[];
  try {
    if (files.length === 0) throw new Error("usage: providers:up <config.json>...");
    instances = files.map((f) => loadProviderConfig(f));
  } catch (e) {
    out("providers.config_error", { error: (e as Error).message });
    process.exit(1);
  }
  const conflicts = findInstanceConflicts(instances);
  if (conflicts.length) {
    out("providers.conflict", { conflicts });
    process.exit(1);
  }

  const children: { providerId: string; role: Role; child: ChildProcess; exited: Promise<void> }[] = [];
  const pending = new Set<string>();
  let stopping = false;

  for (const inst of instances) {
    const roles: Role[] = inst.device ? ["server", "device"] : ["server"];
    for (const role of roles) {
      const tag = `${inst.providerId}/${role}`;
      pending.add(tag);
      // argv: node flags + entry file only. PROVIDER_CONFIG selects the instance; the secret
      // stays in the inherited env under the name the config gives.
      const child = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", "--import", "tsx", ENTRY[role]], {
        cwd: ROOT,
        env: childEnv(process.env, inst),
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exited = new Promise<void>((r) =>
        child.once("exit", (code, signal) => {
          out("provider.exit", { providerId: inst.providerId, role, pid: child.pid, code, signal });
          if (pending.delete(tag) && !stopping) {
            out("providers.start_failed", { providerId: inst.providerId, role });
            void shutdown(1);
          }
          r();
        }),
      );
      for (const [stream, name] of [
        [child.stdout!, "stdout"],
        [child.stderr!, "stderr"],
      ] as const) {
        createInterface({ input: stream }).on("line", (line) => {
          process.stdout.write(`[${tag}] ${name === "stderr" ? "ERR " : ""}${line}\n`);
          if (pending.has(tag) && isReadyLine(role, line)) {
            pending.delete(tag);
            if (pending.size === 0 && !stopping) {
              out("providers.ready", {
                instances: instances.map((i) => ({
                  providerId: i.providerId,
                  port: i.port,
                  devicePort: i.device?.port ?? null,
                  payTo: i.payTo,
                  dbPath: i.dbPath,
                  pids: Object.fromEntries(children.filter((c) => c.providerId === i.providerId).map((c) => [c.role, c.child.pid])),
                })),
              });
            }
          }
        });
      }
      children.push({ providerId: inst.providerId, role, child, exited });
    }
  }

  async function shutdown(code: number) {
    if (stopping) return;
    stopping = true;
    out("providers.stopping", {});
    for (const c of children) if (c.child.exitCode === null && c.child.signalCode === null) c.child.kill("SIGTERM");
    await Promise.all(children.map((c) => c.exited));
    out("providers.stopped", {});
    process.exit(code);
  }
  process.once("SIGINT", () => void shutdown(0));
  process.once("SIGTERM", () => void shutdown(0));
}

main();
