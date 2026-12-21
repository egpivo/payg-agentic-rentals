// Task 010.2 (Gate D2), CI: the full local recursive E2E on real OS processes (127.0.0.1 only,
// MOCK payments): storyline + drills A/B/C + isolation/loopback/network-guard checks + clean
// teardown — the same code `npm run demo:e2e` runs. Also: `npm run demo:up` shuts down every child
// on SIGINT and on SIGTERM (no orphans, run directory removed).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { osListeners } from "../src/os-inspect.ts";
import { runE2E } from "../src/run.ts";
import { scanArtifact } from "../src/secret-scan.ts";
import { ENTRY, envIsolation, isAlive, NODE_ARGS, ROOT, startTopology, until } from "../src/topology.ts";

const base = mkdtempSync(join(tmpdir(), "payg-d2-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

/**
 * Task 011.0: follow demo:up's printed instructions literally — an MCP started with exactly the
 * printed PAYG_* values (and nothing else but PATH) can reserve and pay (MOCK) under the demo policy.
 */
async function demoUpCustomerWorks(ready: any) {
  const cust = ready.customer;
  assert.equal(ready.mode, "MOCK");
  assert.match(cust.policy.kind, /DEMO\/MOCK/);
  assert.ok(existsSync(cust.policy.file));
  assert.equal(statSync(cust.policy.file).mode & 0o777, 0o600);
  assert.match(readFileSync(join(cust.PAYG_MCP_HOME, "DEMO_POLICY.txt"), "utf8"), /DEMO\/MOCK/);
  const env: Record<string, string> = { PATH: process.env.PATH ?? "" };
  for (const [k, v] of Object.entries(cust)) if (k.startsWith("PAYG_")) env[k] = String(v);
  const client = new Client({ name: "demo-up-check", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [...NODE_ARGS, ENTRY.mcp], cwd: ROOT, env, stderr: "ignore" }),
  );
  try {
    const callT = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(((await client.callTool({ name, arguments: args })) as any).content[0].text);
    const list = await callT("list_resources", {});
    const res = list.data[0];
    const r = await callT("reserve_resource", {
      requestId: "demo-up-check-01",
      resourceId: res.resourceId,
      durationSec: res.pricing[0].durationSec,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    let a = await callT("activate_rental", { rentalId: r.data.rentalId });
    if (!a.ok && a.code === "PAYMENT_PENDING")
      a = await until("activation", async () => {
        const x = await callT("activate_rental", { rentalId: r.data.rentalId });
        return x.ok ? x : null;
      });
    assert.equal(a.ok, true, JSON.stringify(a)); // not POLICY_MISSING: the printed home has the demo policy
    assert.equal(a.mode, "MOCK");
    await callT("release_rental", { rentalId: r.data.rentalId });
  } finally {
    await client.close();
  }
}

describe("D2: local recursive E2E on the multi-process topology", () => {
  test("storyline + drills A, B, C; loopback only; no secrets; clean teardown", { timeout: 240_000 }, async () => {
    const r = await runE2E({ baseDir: base, label: "ci" });
    const gates = (r.transcript as any).gates as Record<string, string>;
    for (const g of [
      "D2-A topology",
      "D2-A outbound blocked/recorded",
      "D2-B happy path",
      "D2-C drill A lost activation response",
      "D2-C drill A-direct lost activation response (no relay)",
      "D2-C drill B MCP SIGKILL after signing",
      "D2-C drill C component unavailable",
      "D2-D no secrets in transcript",
    ])
      assert.equal(gates[g], "PASS", g);
    assert.deepEqual(scanArtifact(r.serialized), []);
    assert.deepEqual(readdirSync(base), [], "no run directory left behind");
  });
});

describe("D2 review P1/P2: secret isolation and listeners, read from the OS", () => {
  test("each provider/composite process holds only its own secret (real launcher, real env)", { timeout: 120_000 }, async (t) => {
    const topo = await startTopology({ baseDir: base });
    try {
      const procs = topo.pids().filter((p) => p.role !== "providers:up" && p.role !== "mock-facilitator");
      assert.equal(procs.length, 4 * 2 + 2);
      for (const p of procs) {
        const owner = topo.secretOwners.find((o) => p.role === `composite:${o.owner}` || p.role.startsWith(`${o.owner}/`))!.owner;
        const e = envIsolation(topo.secretOwners, p.pid, owner);
        t.diagnostic(`${p.role} pid=${p.pid} method=${e.method} own=${e.ownSecretPresent} foreign=${e.foreignSecretNames.length}`);
        assert.equal(e.ownSecretPresent, true, `${p.role}: positive control, own secret visible to the OS read`);
        assert.deepEqual(e.foreignSecretNames, [], `${p.role}: other providers' secret names`);
        assert.equal(e.foreignSecretValues, 0, `${p.role}: other providers' secret values`);
      }
      // Negative control: the OS read does detect foreign secrets — the launcher holds the 4 it hands out.
      const launcher = envIsolation(topo.secretOwners, topo.providersUp.pid, "__launcher__");
      assert.deepEqual(launcher.foreignSecretNames.sort(), topo.primitives.map((p) => p.secretEnv).sort());
      const fac = envIsolation(topo.secretOwners, topo.fac.pid, null);
      assert.deepEqual([fac.foreignSecretNames, fac.foreignSecretValues], [[], 0], "mock facilitator holds no secret");
      for (const p of topo.pids().filter((x) => x.role !== "providers:up")) {
        const l = osListeners(p.pid);
        t.diagnostic(`${p.role} listeners via ${l.method}: ${l.listening.join(",")}`);
        assert.ok(l.listening.length >= 1);
        for (const a of l.listening) assert.match(a, /^127\.0\.0\.1:\d+$/);
      }
    } finally {
      await topo.teardown();
    }
  });
});

describe("D2: demo:up starts the topology and stops every child", () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    test(`${signal}: every child exits, no orphans, run directory removed`, { timeout: 120_000 }, async () => {
      const c = spawn(process.execPath, [...NODE_ARGS, join(ROOT, "apps/e2e/src/demo-up.ts")], {
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? "", TMPDIR: base },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const lines: string[] = [];
      createInterface({ input: c.stdout! }).on("line", (l) => lines.push(l));
      createInterface({ input: c.stderr! }).on("line", (l) => lines.push(l));
      const exited = new Promise<number | null>((r) => c.once("exit", (code) => r(code)));
      const ready = JSON.parse(await until("demo.ready", () => lines.find((l) => l.includes('"event":"demo.ready"')), 90_000));
      const pids: number[] = [
        ready.facilitator.pid,
        ...ready.primitives.flatMap((p: any) => p.pids),
        ...ready.composites.map((x: any) => x.pid),
      ];
      assert.equal(pids.length, 1 + 4 * 2 + 2);
      assert.equal(new Set(pids).size, pids.length);
      for (const p of pids) assert.ok(isAlive(p), `pid ${p} running`);
      assert.ok(existsSync(ready.runDir));
      for (const u of [
        ready.facilitator.url,
        ...ready.primitives.flatMap((p: any) => [p.url, p.device]),
        ...ready.composites.map((x: any) => x.url),
      ])
        assert.match(u, /^http:\/\/127\.0\.0\.1:\d+$/);
      if (signal === "SIGINT") await demoUpCustomerWorks(ready);
      c.kill(signal);
      assert.equal(await exited, 0);
      await until("no orphan", () => pids.every((p) => !isAlive(p)), 15_000);
      assert.ok(lines.some((l) => l.includes('"event":"demo.stopped"')));
      assert.ok(!existsSync(ready.runDir), "run directory removed");
    });
  }
});
