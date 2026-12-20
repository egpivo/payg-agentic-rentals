// Task 010.2 (Gate D2): one complete E2E run = topology up → isolation + loopback checks →
// storyline → drills A, B, C → network-guard report → teardown (no process, no temp dir left).
// Used by `npm run demo:e2e` (writes docs/demo/) and by apps/e2e/test/d2-e2e.test.ts (CI).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import {
  assertNoSecrets,
  customerSecrets,
  drillComponentUnavailable,
  drillKillAfterSign,
  drillLostActivation,
  storyline,
  Transcript,
} from "./storyline.ts";
import { isAlive, startTopology, type Topology, until } from "./topology.ts";

/** Listening TCP sockets of a pid according to the OS (lsof, else ss); null if neither exists. */
export function osListeners(pid: number): string[] | null {
  const l = spawnSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" });
  if (!l.error)
    return l.stdout
      .split("\n")
      .filter((x) => x.startsWith("n"))
      .map((x) => x.slice(1));
  const s = spawnSync("ss", ["-Hltnp"], { encoding: "utf8" });
  if (s.error) return null;
  return s.stdout
    .split("\n")
    .filter((x) => x.includes(`pid=${pid},`))
    .map((x) => x.trim().split(/\s+/)[3]);
}

export function isolationReport(t: Topology) {
  const procs = t.pids();
  const pids = procs.map((p) => p.pid);
  assert.equal(new Set(pids).size, pids.length, "every role is its own process");
  for (const p of procs) assert.ok(isAlive(p.pid), `${p.role} (pid ${p.pid}) running`);
  const dbs = [...t.primitives.map((p) => p.dbPath), ...t.composites.map((c) => c.dbPath), ...t.composites.map((c) => c.orchestrationDb)];
  assert.equal(new Set(dbs).size, dbs.length, "separate DBs");
  const payTos = [...t.primitives.map((p) => p.payTo), ...t.composites.map((c) => c.payTo)];
  assert.equal(new Set(payTos).size, payTos.length, "separate payTo");
  const listeners = procs
    .filter((p) => p.role !== "providers:up")
    .map((p) => {
      const l = osListeners(p.pid);
      if (l !== null) {
        assert.ok(l.length >= 1, `${p.role}: listening`);
        for (const a of l) assert.match(a, /^127\.0\.0\.1:\d+$/, `${p.role} listens on ${a}`);
      }
      return { role: p.role, pid: p.pid, listening: l ?? "unverified (no lsof/ss)" };
    });
  return {
    roles: procs,
    dataDirs: [
      ...t.primitives.map((p) => ({ role: p.providerId, db: rel(t, p.dbPath) })),
      ...t.composites.map((c) => ({ role: c.providerId, db: rel(t, c.dbPath) })),
    ],
    listeners,
  };
}
const rel = (t: Topology, p: string) => p.replace(t.dir, "<run>");

/** Every process that ran installed the guard; count refused (non-loopback) attempts. */
export function networkReport(t: Topology, expectedPids: number[]) {
  const rows = readFileSync(t.guardLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { event: string; pid: number; role: string; host?: string; mainThread?: boolean });
  const installed = new Set(rows.filter((r) => r.event === "guard.installed" && r.mainThread !== false).map((r) => r.pid));
  const refused = rows.filter((r) => r.event === "network.refused");
  for (const pid of expectedPids) assert.ok(installed.has(pid), `network guard installed in pid ${pid}`);
  assert.equal(refused.length, 0, `non-loopback connection attempts: ${JSON.stringify(refused)}`);
  return { guardedProcesses: installed.size, expectedProcessesGuarded: expectedPids.length, outboundNonLoopbackAttempts: refused.length };
}

export interface RunResult {
  transcript: Record<string, unknown>;
  serialized: string;
}

export async function runE2E(opts: { baseDir?: string; label: string }): Promise<RunResult> {
  const started = Date.now();
  const tr = new Transcript();
  const leaks: string[] = [];
  const t = await startTopology({ baseDir: opts.baseDir });
  const runDir = t.dir;
  let topology: unknown;
  let gates: Record<string, string> = {};
  const customerPids: number[] = [];
  try {
    const iso = isolationReport(t);
    topology = { ...iso, facilitator: t.facUrl, customerTarget: { providerId: t.customerTarget.providerId, url: t.customerTarget.url } };
    gates["D2-A topology"] = "PASS";
    const s = await storyline(t, tr);
    customerPids.push(s.customerPid);
    leaks.push(...customerSecrets(s.home));
    gates["D2-B happy path"] = "PASS";
    await drillLostActivation(t, tr, leaks);
    gates["D2-C drill A lost activation response"] = "PASS";
    await drillKillAfterSign(t, tr, leaks);
    gates["D2-C drill B MCP SIGKILL after signing"] = "PASS";
    await drillComponentUnavailable(t, tr, leaks);
    gates["D2-C drill C component unavailable"] = "PASS";
    // Customer MCP pids come from the guard log (each customer process registered itself).
    const custPids = readFileSync(t.guardLog, "utf8")
      .split("\n")
      .filter((l) => l.includes('"role":"customer-mcp:') && l.includes('"guard.installed"') && !l.includes('"mainThread":false'))
      .map((l) => JSON.parse(l).pid as number);
    tr.add("network", "guard.report", {
      ...networkReport(t, [...t.pids().map((p) => p.pid), ...custPids]),
      customerMcpProcesses: custPids.length,
    });
    gates["D2-A outbound blocked/recorded"] = "PASS";
  } finally {
    const pidsBefore = t.pids().map((p) => p.pid);
    await t.teardown();
    await until("no topology process left", () => pidsBefore.every((p) => !isAlive(p)), 15_000);
    assert.ok(!existsSync(runDir), "run directory removed");
    tr.add("teardown", "clean", { processesLeft: pidsBefore.filter(isAlive).length, runDirRemoved: !existsSync(runDir) });
  }
  const transcript = {
    run: opts.label,
    mode: "mock (no TestNet/MainNet, no real signer, loopback only)",
    durationMs: Date.now() - started,
    gates,
    topology,
    steps: tr.steps,
  };
  const serialized = JSON.stringify(transcript, null, 2).replaceAll(runDir, "<run>");
  assertNoSecrets(serialized, [...leaks, ...t.secretValues]);
  gates = { ...gates, "D2-D no secrets in transcript": "PASS" };
  (transcript as any).gates = gates;
  return { transcript, serialized: JSON.stringify(transcript, null, 2).replaceAll(runDir, "<run>") };
}
