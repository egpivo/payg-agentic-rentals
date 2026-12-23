// Task 011 Phase 1C: `npm run payg:up` as a library, so the C-gates can drive the same code in-process.
//
// startPayg() starts the local recursive topology (MOCK, 127.0.0.1 only), creates one customer MCP
// home per profile, starts the read-only dashboard for the "demo" profile and writes the profiles
// that the shared launcher (integrations/payg-rentals/bin/payg.mjs) reads:
//
//   ~/.payg/profiles/demo.json      capability reserve: full rental lifecycle, MOCK payments only
//   ~/.payg/profiles/readonly.json  capability readonly: inspect only, its own home (shares nothing)
//
// A profile holds no secret: it points to the MCP home, where the renter key lives (0600) as before.
// Each profile has its own home, hence its own renter identity, rentals and payment journal.
// stop() removes the profiles it wrote, stops every process and removes the run directory.
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { SecretsStore } from "../../rental-mcp/src/secrets-store.ts";
import { DEFAULT_TOPOLOGY, NODE_ARGS, ROOT, startTopology, type Topology, until } from "./topology.ts";

/**
 * Hold times for people and AI agents. The demo topology's holds suit scripted tests (the customer
 * hold is 25 s), but a person or an agent reads the quote, confirms and then pays, and each tool
 * approval can take seconds. payg:up therefore starts the same topology with longer holds; nothing
 * else changes (providers, prices, durations, policy). A composite's hold must nest inside its
 * components' holds minus its margins, so every level is raised: providers 300 s, event package
 * 260 s, media campaign 120 s. The scripted gates keep using the demo topology unchanged.
 */
export const AGENT_HOLDS = {
  primitiveSec: 300,
  compositeSec: { "event-production": 260, "media-campaign": 120 } as Record<string, number>,
};

/** Write the agent-paced copy of the demo topology into `dir`; returns its topology file. */
export function agentTopology(dir: string): string {
  const topo = JSON.parse(readFileSync(DEFAULT_TOPOLOGY, "utf8"));
  const copy = (f: string, edit: (c: any) => void) => {
    const c = JSON.parse(readFileSync(resolve(ROOT, f), "utf8"));
    edit(c);
    const out = join(dir, basename(f));
    writeFileSync(out, JSON.stringify(c, null, 2), { mode: 0o600 });
    return out;
  };
  topo.primitives = topo.primitives.map((f: string) =>
    copy(f, (c) => {
      for (const r of c.catalog) r.holdSec = AGENT_HOLDS.primitiveSec;
    }),
  );
  topo.composites = topo.composites.map((f: string) =>
    copy(f, (c) => {
      const h = AGENT_HOLDS.compositeSec[c.providerId];
      if (h) for (const r of c.resources) r.holdSec = h;
    }),
  );
  const file = join(dir, "agent-topology.json");
  writeFileSync(file, JSON.stringify(topo, null, 2), { mode: 0o600 });
  return file;
}

export const PROFILE_NAMES = ["demo", "readonly"] as const;
export type ProfileName = (typeof PROFILE_NAMES)[number];

export interface Profile {
  version: 1;
  name: ProfileName;
  mode: "mock";
  capability: "reserve" | "readonly";
  description: string;
  repoRoot: string;
  providerUrl: string;
  deviceUrl: string;
  home: string;
  dashboardUrl: string | null;
  pid: number;
  createdAt: string;
  netGuard: { nodeOptions: string; log: string };
}

export interface Payg {
  t: Topology;
  profiles: Record<ProfileName, Profile>;
  profileFiles: Record<ProfileName, string>;
  dashboard: { proc: ChildProcess; url: string; stderr: () => string };
  stop(): Promise<void>;
}

export const profileDir = (home = homedir()) => join(home, ".payg", "profiles");

const pidAlive = (pid: unknown) => {
  if (typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export async function startPayg(opts: { dashboardPort?: number; log?: (l: string) => void } = {}): Promise<Payg> {
  const dir = profileDir();
  // One payg:up per user: a second one would overwrite the first one's profiles.
  for (const n of PROFILE_NAMES) {
    const f = join(dir, `${n}.json`);
    if (!existsSync(f)) continue;
    let owner: unknown;
    try {
      owner = JSON.parse(readFileSync(f, "utf8")).pid;
    } catch {
      owner = undefined;
    }
    if (pidAlive(owner) && owner !== process.pid) throw new Error(`PAYG is already running (pid ${owner}); stop it first`);
  }

  const cfgDir = mkdtempSync(join(tmpdir(), "payg-agent-config-"));
  let t: Topology;
  try {
    t = await startTopology({ log: opts.log, topologyFile: agentTopology(cfgDir) });
  } catch (e) {
    rmSync(cfgDir, { recursive: true, force: true });
    throw e;
  }
  let dashProc: ChildProcess | undefined;
  const written: string[] = [];
  const stop = async () => {
    for (const f of written) {
      try {
        if (JSON.parse(readFileSync(f, "utf8")).pid === process.pid) rmSync(f, { force: true });
      } catch {
        /* already gone */
      }
    }
    if (dashProc && dashProc.exitCode === null) {
      dashProc.kill("SIGTERM");
      await until("dashboard stopped", () => dashProc?.exitCode !== null || dashProc?.signalCode !== null, 10_000).catch(() =>
        dashProc?.kill("SIGKILL"),
      );
    }
    await t.teardown();
    rmSync(cfgDir, { recursive: true, force: true });
  };
  try {
    const url = t.customerTarget.url;
    const homes = {} as Record<ProfileName, string>;
    for (const n of PROFILE_NAMES) {
      homes[n] = t.customerHome(n, url);
      writeFileSync(
        join(homes[n], "DEMO_POLICY.txt"),
        "policy.json in this directory is a DEMO/MOCK spending policy written by `npm run payg:up`.\n" +
          "It only allows simulated (MOCK) payments to the local demo composite. Do not reuse it for any real payment.\n",
        { mode: 0o600 },
      );
      // Create the renter identity now, so the dashboard and the read-only profile work before any reservation.
      await new SecretsStore(homes[n], url).read();
    }

    // Dashboard for the demo profile (the one the agent changes).
    let err = "";
    dashProc = spawn(process.execPath, [...NODE_ARGS, join(ROOT, "apps/rental-mcp/src/dashboard/main.ts")], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH ?? "",
        PAYG_PAYMENT_MODE: "mock",
        PAYG_PROVIDER_URL: url,
        PAYG_DEVICE_URL: url,
        PAYG_MCP_HOME: homes.demo,
        PAYG_MCP_CAPABILITY: "reserve",
        PAYG_DASHBOARD_PORT: String(opts.dashboardPort ?? 8790),
        ...t.guardEnv("dashboard:demo"),
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    dashProc.stderr?.on("data", (c) => {
      err += c.toString();
    });
    const dashUrl = await until(
      "dashboard ready",
      () => {
        if (dashProc?.exitCode !== null)
          throw new Error(`dashboard exited (${dashProc?.exitCode}); is port ${opts.dashboardPort ?? 8790} in use?`);
        const l = err.split("\n").find((x) => x.includes('"event":"dashboard.ready"'));
        return l ? (JSON.parse(l.slice(l.indexOf("{"))).url as string) : null;
      },
      20_000,
    );

    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(join(dir, ".."), 0o700);
    chmodSync(dir, 0o700);
    const g = t.guardEnv("customer-mcp");
    const profiles = {} as Record<ProfileName, Profile>;
    const profileFiles = {} as Record<ProfileName, string>;
    for (const n of PROFILE_NAMES) {
      const p: Profile = {
        version: 1,
        name: n,
        mode: "mock",
        capability: n === "demo" ? "reserve" : "readonly",
        description:
          n === "demo"
            ? "DEMO/MOCK: full rental lifecycle with simulated payments on the local topology"
            : "DEMO/MOCK: inspect only; cannot reserve, activate, operate or release",
        repoRoot: ROOT,
        providerUrl: url,
        deviceUrl: url,
        home: homes[n],
        dashboardUrl: n === "demo" ? dashUrl : null,
        pid: process.pid,
        createdAt: new Date().toISOString(),
        netGuard: { nodeOptions: g.NODE_OPTIONS, log: g.PAYG_NET_GUARD_LOG },
      };
      const f = join(dir, `${n}.json`);
      writeFileSync(f, `${JSON.stringify(p, null, 2)}\n`, { mode: 0o600 });
      chmodSync(f, 0o600);
      written.push(f);
      profiles[n] = p;
      profileFiles[n] = f;
    }
    return { t, profiles, profileFiles, dashboard: { proc: dashProc, url: dashUrl, stderr: () => err }, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}
