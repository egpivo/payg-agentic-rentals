// Task 010.2 (Gate D2), CI: the full local recursive E2E on real OS processes (127.0.0.1 only,
// MOCK payments): storyline + drills A/B/C + isolation/loopback/network-guard checks + clean
// teardown — the same code `npm run demo:e2e` runs. Also: `npm run demo:up` shuts down every child
// on SIGINT and on SIGTERM (no orphans, run directory removed).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, describe, test } from "node:test";
import { runE2E } from "../src/run.ts";
import { scanArtifact } from "../src/secret-scan.ts";
import { isAlive, NODE_ARGS, ROOT, until } from "../src/topology.ts";

const base = mkdtempSync(join(tmpdir(), "payg-d2-test-"));
after(() => rmSync(base, { recursive: true, force: true }));

describe("D2: local recursive E2E on the multi-process topology", () => {
  test("storyline + drills A, B, C; loopback only; no secrets; clean teardown", { timeout: 240_000 }, async () => {
    const r = await runE2E({ baseDir: base, label: "ci" });
    const gates = (r.transcript as any).gates as Record<string, string>;
    for (const g of [
      "D2-A topology",
      "D2-A outbound blocked/recorded",
      "D2-B happy path",
      "D2-C drill A lost activation response",
      "D2-C drill B MCP SIGKILL after signing",
      "D2-C drill C component unavailable",
      "D2-D no secrets in transcript",
    ])
      assert.equal(gates[g], "PASS", g);
    assert.deepEqual(scanArtifact(r.serialized), []);
    assert.deepEqual(readdirSync(base), [], "no run directory left behind");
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
      c.kill(signal);
      assert.equal(await exited, 0);
      await until("no orphan", () => pids.every((p) => !isAlive(p)), 15_000);
      assert.ok(lines.some((l) => l.includes('"event":"demo.stopped"')));
      assert.ok(!existsSync(ready.runDir), "run directory removed");
    });
  }
});
