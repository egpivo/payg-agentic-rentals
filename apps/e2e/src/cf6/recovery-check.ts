// Task 015 CF-6a: restart / recovery drill for the persistent MOCK runtime (real processes, loopback,
// MOCK only). Used by apps/e2e/test/cf6a-persistent.test.ts and runnable by hand:
//   node --import tsx apps/e2e/src/cf6/recovery-check.ts [--deploy-ports]
//
// It uses a fresh temporary HOME and runtime directory (never ~/.payg or the deployment directory) and
// by default a runtime config with free ephemeral ports (--deploy-ports uses config/cf6/runtime.json,
// i.e. 8790/88xx, and needs them free). Every process it starts, it stops; it checks that none is left.
//
// R1 start: preflight passes, payg:serve ready, every listener on 127.0.0.1, files 0600 / dirs 0700
// R2 MCP (stdio, through the plugin launcher, as Claude Code starts it): reserve + activate a MOCK rental
// R3 dashboard: GET-only (405 for every other method), Host check, tunnel-emulated ingress (B-2), no file exposure
// R4 SIGTERM: clean stop (exit 0), no process left, profiles removed, state kept
// R5 restart: same rental, same payment evidence, the mock ledger restored, same renter identity
// R6 kill -9 of payg:serve: every child stops by itself (parent-watch), restart, state survives
// R7 kill -9 of one child: payg:serve stops everything and exits 1 (supervisor restarts)
// R8 supervisor (deploy/cf6/payg-supervise.sh): restarts payg:serve after kill -9, stops cleanly on SIGTERM
// R9 reset: refused while running (R8) and without confirmation; archives state; next start is a fresh demo; purge
// R10 hung dashboard (SIGSTOP): the liveness self-check stops the runtime with exit 1, nothing left running
// Any subset of phases can run (--phases=R1,R2,R4); the test suite splits them over three files.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { launch, type Session } from "../integration-check.ts";
import { call, type Envelope, Transcript } from "../storyline.ts";
import { freePort, isAlive, NODE_ARGS, ROOT, until } from "../topology.ts";
import { DEPLOY_CONFIG } from "./plan.ts";
import { rawRequest, startTunnelEmulator } from "./tunnel-emulator.ts";

const SERVE = join(ROOT, "apps/e2e/src/cf6/serve-main.ts");
const PREFLIGHT = join(ROOT, "apps/e2e/src/cf6/preflight-main.ts");
const RESET = join(ROOT, "apps/e2e/src/cf6/reset-main.ts");
const SUPERVISE = join(ROOT, "deploy/cf6/payg-supervise.sh");

interface Run {
  proc: ChildProcess;
  lines: string[];
  exit: Promise<number | null>;
  waitLine(re: RegExp, from?: number, timeoutMs?: number): Promise<any>;
}

function start(cmd: string, args: string[], env: Record<string, string>): Run {
  const proc = spawn(cmd, args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  const lines: string[] = [];
  for (const s of [proc.stdout!, proc.stderr!]) createInterface({ input: s }).on("line", (l) => lines.push(l));
  const exit = new Promise<number | null>((r) => proc.once("exit", (code) => r(code)));
  return {
    proc,
    lines,
    exit,
    waitLine: (re, from = 0, timeoutMs = 90_000) =>
      until(
        `line ${re}`,
        () => {
          const l = lines.slice(from).find((x) => re.test(x));
          return l ? JSON.parse(l.slice(l.indexOf("{"))) : null;
        },
        timeoutMs,
        100,
      ).catch((e) => {
        throw new Error(`${(e as Error).message}\n${lines.slice(-15).join("\n")}`);
      }),
  };
}

const listeners = (ports: number[]) => {
  const out: string[] = [];
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"])
    for (const l of readFileSync(f, "utf8").split("\n").slice(1)) {
      const c = l.trim().split(/\s+/);
      if (c[3] !== "0A") continue;
      const [h, p] = c[1].split(":");
      const port = Number.parseInt(p, 16);
      if (!ports.includes(port)) continue;
      const ip =
        h.length === 8
          ? (h.match(/../g) as string[])
              .reverse()
              .map((x) => Number.parseInt(x, 16))
              .join(".")
          : h === "00000000000000000000000001000000"
            ? "::1"
            : h;
      out.push(`${ip}:${port}`);
    }
  return out;
};

const walk = (d: string, out: string[] = []) => {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    out.push(p);
    if (lstatSync(p).isDirectory()) walk(p, out);
  }
  return out;
};

export const PHASES = ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8", "R9", "R10"] as const;
export type Phase = (typeof PHASES)[number];

/**
 * Run the given phases (default: all) in order. Each phase states whether it needs the runtime running
 * or stopped and the drill starts (R1 checks) or stops (SIGTERM) it in between, so any subset is valid.
 */
export async function runRecoveryCheck(opts: { phases?: Phase[]; deployPorts?: boolean; log?: (l: string) => void } = {}) {
  const say = opts.log ?? (() => {});
  const phases = new Set<Phase>(opts.phases ?? PHASES);
  const base = mkdtempSync(join(tmpdir(), "payg-cf6a-"));
  const home = join(base, "home");
  const runtimeDir = join(base, "runtime");
  mkdirSync(home, { mode: 0o700 });
  let configFile = DEPLOY_CONFIG;
  if (!opts.deployPorts) {
    const c = JSON.parse(readFileSync(DEPLOY_CONFIG, "utf8"));
    c.ports.dashboard = await freePort();
    c.ports.mockFacilitator = await freePort();
    for (const id of Object.keys(c.ports.primitives)) c.ports.primitives[id] = { server: await freePort(), device: await freePort() };
    for (const id of Object.keys(c.ports.composites)) c.ports.composites[id] = await freePort();
    configFile = join(base, "runtime-test.json");
    writeFileSync(configFile, JSON.stringify(c, null, 2), { mode: 0o600 });
  }
  const cfg = JSON.parse(readFileSync(configFile, "utf8"));
  const allPorts: number[] = [
    cfg.ports.dashboard,
    cfg.ports.mockFacilitator,
    ...Object.values<any>(cfg.ports.primitives).flatMap((p) => [p.server, p.device]),
    ...Object.values<number>(cfg.ports.composites),
  ];
  const dashPort: number = cfg.ports.dashboard;
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    PAYG_RUNTIME_DIR: runtimeDir,
    PAYG_SERVE_HEALTH_MS: "1000",
    ...(configFile === DEPLOY_CONFIG ? {} : { PAYG_RUNTIME_CONFIG: configFile }),
  };
  const gates: Record<string, string> = {};
  const evidence: Record<string, unknown> = {
    config: configFile === DEPLOY_CONFIG ? "deployment" : "test (ephemeral ports)",
    phases: [...phases],
    ports: allPorts,
  };
  const started: Run[] = [];
  const sessions: Session[] = [];
  const tr = new Transcript();
  const once = async (script: string, args: string[] = []) => {
    const r = start(process.execPath, [...NODE_ARGS, script, ...args], env);
    started.push(r);
    const code = await r.exit;
    const l = r.lines.find((x) => x.startsWith("{"));
    return { code, out: l ? JSON.parse(l) : null };
  };
  const childPids = (ready: any) => (ready.pids as { pid: number }[]).map((p) => p.pid);
  const mcp = async () => {
    const s = await launch("claude-code", home);
    sessions.push(s);
    return s;
  };
  const callT = (s: Session, tool: string, args: Record<string, unknown> = {}) => call(tr, "cf6a", s, tool, args) as Promise<Envelope>;
  const dash = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    rawRequest(`http://127.0.0.1:${dashPort}`, { method, path, headers: { host: `127.0.0.1:${dashPort}`, ...headers } });
  const secretsOf = () => readFileSync(join(runtimeDir, "state/customers/demo/secrets.json"), "utf8");
  const txIds = (x: Envelope) => [...JSON.stringify(x.data).matchAll(/"txId":"([^"]+)"/g)].map((m) => m[1]).sort();
  const listHas = async (id: string) => {
    const s = await mcp();
    const l = await callT(s, "list_rentals");
    await s.close();
    assert.equal(l.ok, true);
    return JSON.stringify(l.data).includes(id);
  };

  // Runtime state between phases.
  let serve: Run | null = null;
  let ready: any = null;
  let rentalId: string | null = null;
  let pay1: Envelope | null = null;
  let secrets1: string | null = null;
  const startServe = async () => {
    const r = start(process.execPath, [...NODE_ARGS, SERVE], env);
    started.push(r);
    const pre = await r.waitLine(/"event":"payg\.preflight"/);
    assert.equal(pre.ok, true, `preflight: ${JSON.stringify(pre.refusals)}`);
    ready = await r.waitLine(/"event":"payg\.ready"/);
    assert.equal(ready.mode, "MOCK");
    serve = r;
    return pre;
  };
  const stopServe = async () => {
    const r = serve as Run | null;
    if (!r) return;
    const pids = childPids(ready);
    r.proc.kill("SIGTERM");
    assert.equal(await r.exit, 0, "payg:serve exits 0 on SIGTERM");
    await until("children gone", () => pids.every((p) => !isAlive(p)), 15_000);
    serve = null;
    return pids;
  };
  const needRunning = async () => {
    if (!serve) await startServe();
  };
  const needStopped = async () => {
    if (serve) await stopServe();
  };

  try {
    if (phases.has("R1")) {
      const pre = await startServe();
      const ls = listeners(allPorts);
      assert.equal(ls.length, allPorts.length, `every fixed port listens: ${ls}`);
      assert.ok(
        ls.every((l) => l.startsWith("127.0.0.1:")),
        `loopback only: ${ls}`,
      );
      const wide = walk(runtimeDir).filter((p) => (lstatSync(p).mode & 0o077) !== 0);
      assert.deepEqual(wide, [], "every runtime file 0600 / dir 0700");
      evidence.r1 = { listeners: ls, files: walk(runtimeDir).length, preflightChecks: pre.checks.length };
      gates["R1 preflight passes, payg:serve ready, loopback only, private files"] = "PASS";
      say("R1 pass");
    }

    if (phases.has("R2")) {
      await needRunning();
      const s = await mcp();
      assert.ok(s.tools.includes("reserve_resource"), "demo profile has the lifecycle tools");
      const res = await callT(s, "reserve_resource", { requestId: "cf6a-0001", resourceId: "campaign-01", durationSec: 180 });
      assert.equal(res.ok, true, JSON.stringify(res));
      const id = res.data.rentalId as string;
      let act = await callT(s, "activate_rental", { rentalId: id });
      if (!act.ok && act.code === "PAYMENT_PENDING")
        act = await until("activation", async () => {
          const x = await callT(s, "activate_rental", { rentalId: id });
          return x.ok ? x : null;
        });
      assert.equal(act.ok, true, JSON.stringify(act));
      pay1 = await callT(s, "get_payment_evidence", { rentalId: id });
      assert.equal(pay1.ok, true);
      assert.equal(pay1.mode, "MOCK");
      assert.ok(txIds(pay1).length >= 1, "MOCK payment evidence has a txId");
      const list1 = await callT(s, "list_rentals");
      assert.ok(JSON.stringify(list1.data).includes(id));
      const mcpPid = s.mcpPid();
      await s.close();
      await until("MCP exited", () => mcpPid === null || !isAlive(mcpPid), 10_000);
      rentalId = id;
      secrets1 = secretsOf();
      evidence.r2 = { rentalId, txIds: txIds(pay1).length, mcpExitedOnClose: true };
      gates["R2 local stdio MCP (plugin launcher): MOCK rental reserved and activated, MCP exits on close"] = "PASS";
      say("R2 pass");
    }

    if (phases.has("R3")) {
      await needRunning();
      const methods: Record<string, number> = {};
      for (const m of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) methods[m] = (await dash("/api/rentals", {}, m)).status;
      assert.ok(
        Object.values(methods).every((x) => x === 405),
        JSON.stringify(methods),
      );
      const direct = {
        loopbackHost: (await dash("/api/policy")).status,
        publicHostNoRewrite: (await dash("/api/policy", { host: "payg.egpivo.dev" })).status,
        crossOrigin: (await dash("/api/policy", { origin: "https://evil.example" })).status,
      };
      assert.deepEqual(direct, { loopbackHost: 200, publicHostNoRewrite: 403, crossOrigin: 403 });
      // B-2: through the emulated ingress (Host rewritten to the loopback authority, Cloudflare headers added).
      const tun = await startTunnelEmulator({ originPort: dashPort, httpHostHeader: `127.0.0.1:${dashPort}` });
      const noRewrite = await startTunnelEmulator({ originPort: dashPort, httpHostHeader: null });
      try {
        const browser = { host: "payg.egpivo.dev", "sec-fetch-site": "same-origin", "user-agent": "cf6a-check" };
        const via = async (path: string, extra: Record<string, string> = {}, method = "GET", t = tun) =>
          rawRequest(t.url, { method, path, headers: { ...browser, ...extra } });
        const pages: Record<string, number> = {};
        for (const p of ["/", "/index.html", "/app.js", "/present.js", "/app.css", "/api/policy", "/api/rentals?limit=5"])
          pages[p] = (await via(p)).status;
        assert.ok(
          Object.values(pages).every((x) => x === 200),
          JSON.stringify(pages),
        );
        assert.equal(JSON.parse((await via("/api/policy")).body).mode, "MOCK");
        if (rentalId) assert.equal(JSON.parse((await via(`/api/rentals/${encodeURIComponent(rentalId)}/payments`)).body).ok, true);
        const files: Record<string, number> = {};
        for (const p of [
          "/provider.sqlite",
          "/payments.json",
          "/secrets.json",
          "/facilitator-evidence.jsonl",
          "/.payg-runtime",
          "/state/customers/demo/secrets.json",
          "/%2e%2e/%2e%2e/etc/passwd",
          "/../package.json",
          "/api/../../package.json",
          "/logs/serve.log",
        ])
          files[p] = (await via(p)).status;
        assert.ok(
          Object.values(files).every((x) => x === 404),
          JSON.stringify(files),
        );
        const tunnelPost = (await via("/api/rentals", { "content-type": "application/json" }, "POST")).status;
        const originPublicHost = (await via("/api/policy", { origin: "https://payg.egpivo.dev" })).status;
        const withoutRewrite = (await via("/api/policy", {}, "GET", noRewrite)).status;
        assert.equal(tunnelPost, 405);
        assert.equal(withoutRewrite, 403, "without httpHostHeader every tunnel request is refused (FORBIDDEN_HOST)");
        assert.equal(originPublicHost, 403, "an explicit Origin of the public host fails closed (documented)");
        assert.match(String((await via("/")).headers["content-security-policy"]), /default-src 'none'/);
        evidence.r3 = { methods, direct, tunnel: { pages, files, post: tunnelPost, withoutRewrite, originPublicHost } };
      } finally {
        await tun.close();
        await noRewrite.close();
      }
      gates["R3 dashboard GET-only, Host/Origin checks, emulated ingress Host rewrite (B-2), no file exposure"] = "PASS";
      say("R3 pass");
    }

    if (phases.has("R4")) {
      await needRunning();
      const pids = (await stopServe()) as number[];
      assert.deepEqual(readdirSync(join(home, ".payg/profiles")), [], "profiles removed on stop");
      assert.ok(existsSync(join(runtimeDir, "state/providers/venue-provider/provider.sqlite")), "state kept");
      assert.ok(!existsSync(join(runtimeDir, "run/serve.json")), "lock released");
      evidence.r4 = { children: pids.length, exit: 0 };
      gates["R4 SIGTERM: exit 0, no process left, profiles removed, lock released, state kept"] = "PASS";
      say("R4 pass");
    }

    if (phases.has("R5")) {
      assert.ok(rentalId && pay1 && secrets1, "R5 needs R2");
      await needStopped();
      await startServe();
      const facLine = readFileSync(join(runtimeDir, "logs/mock-facilitator.log"), "utf8")
        .trim()
        .split("\n")
        .filter((l) => l.includes("mock_facilitator.start"))
        .pop() as string;
      const restored = JSON.parse(facLine).restored;
      assert.ok(restored.settlements >= 1, `mock ledger restored: ${JSON.stringify(restored)}`);
      const s = await mcp();
      const list2 = await callT(s, "list_rentals");
      assert.ok(JSON.stringify(list2.data).includes(rentalId), "rental survives restart");
      const pay2 = await callT(s, "get_payment_evidence", { rentalId });
      assert.equal(pay2.ok, true);
      assert.deepEqual(txIds(pay2), txIds(pay1), "same MOCK payment evidence after restart");
      await s.close();
      assert.equal(secretsOf(), secrets1, "same renter identity");
      assert.ok(
        JSON.stringify(JSON.parse((await dash("/api/rentals")).body)).includes(rentalId),
        "dashboard shows the rental after restart",
      );
      evidence.r5 = { restored, txIds: txIds(pay2).length };
      gates["R5 restart: rental, payment evidence, renter identity and mock ledger survive"] = "PASS";
      say("R5 pass");
    }

    if (phases.has("R6")) {
      assert.ok(rentalId, "R6 needs R2");
      await needRunning();
      const r = serve as unknown as Run;
      const pids = childPids(ready);
      r.proc.kill("SIGKILL");
      await r.exit;
      serve = null;
      const t0 = Date.now();
      await until("orphans stop themselves", () => pids.every((p) => !isAlive(p)), 20_000, 100);
      const orphanStopMs = Date.now() - t0;
      assert.ok(existsSync(join(runtimeDir, "run/serve.json")), "stale lock left by the killed runtime");
      await startServe(); // asserts the preflight passes: a stale lock is not a refusal
      assert.ok(await listHas(rentalId), "rental survives kill -9");
      evidence.r6 = { orphanStopMs, children: pids.length };
      gates["R6 kill -9 payg:serve: children stop by themselves, restart works, state survives"] = "PASS";
      say("R6 pass");
    }

    if (phases.has("R7")) {
      await needRunning();
      const r = serve as unknown as Run;
      const pids = childPids(ready);
      const victim = (ready.pids as { role: string; pid: number }[]).find((p) => p.role === "composite:media-campaign")!;
      process.kill(victim.pid, "SIGKILL");
      assert.equal(await r.exit, 1, "payg:serve exits 1 when a child dies");
      serve = null;
      const stopping = r.lines.map((l) => (l.startsWith("{") ? JSON.parse(l) : {})).find((j) => j.event === "payg.stopping");
      assert.equal(stopping.reason, "child_exited");
      await until("all stopped", () => pids.every((p) => !isAlive(p)), 15_000);
      evidence.r7 = { killed: victim.role, serveExit: 1 };
      gates["R7 kill -9 of a child: payg:serve stops everything, exit 1"] = "PASS";
      say("R7 pass");
    }

    if (phases.has("R8")) {
      await needStopped();
      const sup = start("bash", [SUPERVISE], env);
      started.push(sup);
      const readyA = await sup.waitLine(/"event":"payg\.ready"/);
      const lockA = JSON.parse(readFileSync(join(runtimeDir, "run/serve.json"), "utf8")).pid as number;
      const nA = sup.lines.length;
      process.kill(lockA, "SIGKILL");
      const restart = await sup.waitLine(/"state":"restarting"/, nA);
      const readyB = await sup.waitLine(/"event":"payg\.ready"/, nA, 120_000);
      const lockB = JSON.parse(readFileSync(join(runtimeDir, "run/serve.json"), "utf8")).pid as number;
      assert.notEqual(lockB, lockA);
      if (rentalId) assert.ok(await listHas(rentalId), "rental survives a supervised crash");
      // While running: reset is refused, preflight reports a transient refusal (75).
      const busy = await once(RESET, ["--confirm-reset-mock-demo"]);
      assert.equal(busy.code, 3);
      assert.equal(busy.out.refusals[0].code, "CF6_ALREADY_RUNNING");
      const pre = await once(PREFLIGHT);
      assert.equal(pre.code, 75, "preflight while running: transient refusal");
      // The loopback guard of every runtime process recorded no refused (non-loopback) connection.
      const guardLog = readFileSync(join(runtimeDir, "state/evidence/network-guard.jsonl"), "utf8");
      assert.ok(guardLog.includes("guard.installed"), "network guard active in the runtime processes");
      assert.ok(!guardLog.includes("network.refused"), "no non-loopback connection attempt");
      sup.proc.kill("SIGTERM");
      assert.equal(await sup.exit, 0, "supervisor stops cleanly");
      await until("supervised runtime gone", () => [lockB, ...childPids(readyB)].every((p) => !isAlive(p)), 15_000);
      evidence.r8 = { killedServe: lockA, restartedServe: lockB, restartDetail: restart.detail, childrenA: childPids(readyA).length };
      gates["R8 supervisor restarts payg:serve after kill -9 and stops cleanly on SIGTERM"] = "PASS";
      say("R8 pass");
    }

    if (phases.has("R9")) {
      if (!existsSync(join(runtimeDir, "state"))) {
        await needRunning(); // something to reset
      }
      secrets1 ??= secretsOf();
      await needStopped();
      const noConfirm = await once(RESET);
      assert.equal(noConfirm.code, 3);
      assert.equal(noConfirm.out.refusals[0].code, "CF6_RESET_NOT_CONFIRMED");
      const reset = await once(RESET, ["--confirm-reset-mock-demo"]);
      assert.equal(reset.code, 0, JSON.stringify(reset.out));
      assert.equal(reset.out.action, "archived");
      assert.ok(existsSync(join(reset.out.archivedTo, "state/providers/venue-provider/provider.sqlite")), "old state archived");
      assert.ok(!existsSync(join(runtimeDir, "state")));
      await startServe();
      if (rentalId) assert.ok(!(await listHas(rentalId)), "fresh demo after reset");
      assert.notEqual(secretsOf(), secrets1, "new renter identity");
      await stopServe();
      const purge = await once(RESET, ["--confirm-reset-mock-demo", "--purge"]);
      assert.equal(purge.code, 0);
      assert.ok(!existsSync(join(runtimeDir, "archive")) && !existsSync(join(runtimeDir, "state")));
      evidence.r9 = { archivedTo: reset.out.archivedTo.replace(base, "<tmp>"), purge: purge.out.action };
      gates["R9 reset: refused while unconfirmed, archives state, fresh demo after, purge"] = "PASS";
      say("R9 pass");
    }
    if (phases.has("R10")) {
      await needRunning();
      const r = serve as unknown as Run;
      const pids = childPids(ready);
      const d = (ready.pids as { role: string; pid: number }[]).find((p) => p.role === "dashboard:demo")!;
      process.kill(d.pid, "SIGSTOP"); // alive but hung: only the health check can see it
      const t0 = Date.now();
      assert.equal(await r.exit, 1, "payg:serve exits 1 when the dashboard is hung");
      serve = null;
      const stopping = r.lines.map((l) => (l.startsWith("{") ? JSON.parse(l) : {})).find((j) => j.event === "payg.stopping");
      assert.equal(stopping.reason, "dashboard_unhealthy");
      await until("all stopped", () => pids.every((p) => !isAlive(p)), 30_000);
      evidence.r10 = { detectedAndStoppedMs: Date.now() - t0 };
      gates["R10 hung dashboard (SIGSTOP): 3 failed MOCK health checks stop the runtime, exit 1"] = "PASS";
      say("R10 pass");
    }
    await needStopped();
    return { gates, evidence };
  } finally {
    for (const s of sessions) await s.close().catch(() => undefined);
    for (const r of started.reverse())
      if (r.proc.exitCode === null && r.proc.signalCode === null) {
        r.proc.kill("SIGTERM");
        await Promise.race([r.exit, new Promise((x) => setTimeout(x, 15_000))]);
        if (r.proc.exitCode === null && r.proc.signalCode === null) r.proc.kill("SIGKILL");
      }
    // Nothing of ours may be left listening.
    await until("ports released", () => listeners(allPorts).length === 0, 20_000).catch(() => undefined);
    evidence.leftListeners = listeners(allPorts);
    rmSync(base, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const only = process.argv.find((a) => a.startsWith("--phases="));
  const r = await runRecoveryCheck({
    deployPorts: process.argv.includes("--deploy-ports"),
    phases: only ? (only.slice("--phases=".length).split(",") as Phase[]) : undefined,
    log: (l) => process.stderr.write(`${l}\n`),
  });
  process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
}
