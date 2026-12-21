// Task 010.2 (Gate D2): the small API additions D2 needs, each tested on its own.
//  1. RECONCILE_INTERVAL_MS (rental-server, composite-provider): optional, bounded, default unchanged.
//  2. MCP operate_device operation: "<role>/<operation>" paths for composites; the original
//     single-segment format still works; traversal, empty segments, illegal chars, overlong refused.
//  3. Mock facilitator POST /_mock/hold-next-settle: holds only the next N first-time settles.
//  4. Composite provider: a non-loopback BIND_HOST is refused by the real process (exit 2, nothing listens).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { reconcileIntervalMs, SettlementConfigError } from "@payg/rental-server";
import { startMockFacilitator } from "../../rental-mcp/src/runtime/mock-facilitator.ts";
import { OPERATION_RE } from "../../rental-mcp/src/server.ts";
import { startMcp, tempHome } from "../../rental-mcp/test/helpers.ts";
import { ENTRY, freePort, NODE_ARGS, ROOT } from "../src/topology.ts";

const base = mkdtempSync(join(tmpdir(), "payg-d2-api-"));
after(() => rmSync(base, { recursive: true, force: true }));

describe("D2 API additions", () => {
  test("reconcileIntervalMs: unset keeps the default; bounded integer otherwise", () => {
    assert.equal(reconcileIntervalMs({}, 10_000), 10_000);
    assert.equal(reconcileIntervalMs({ RECONCILE_INTERVAL_MS: "" }, 5_000), 5_000);
    assert.equal(reconcileIntervalMs({ RECONCILE_INTERVAL_MS: "500" }, 5_000), 500);
    for (const bad of ["0", "99", "3600001", "1.5", "-1", "abc", "1e3"])
      assert.throws(() => reconcileIntervalMs({ RECONCILE_INTERVAL_MS: bad }, 5_000), SettlementConfigError, bad);
  });

  test("operate_device operation: the original single segment, or '/'-separated segments only", () => {
    for (const ok of ["unlock", "self_test", "measure", "a.b-c", "event/venue/unlock", "ads/publish", "a.b-c/d_e"])
      assert.match(ok, OPERATION_RE);
    for (const bad of [
      "",
      ".",
      "..",
      "../unlock",
      "event/../unlock",
      "event/./unlock",
      "event/..",
      "/unlock",
      "unlock/",
      "a//b",
      "a b",
      "a?b",
      "a\\b",
      "a/b#c",
      "%2e%2e/x",
      "a;b",
      "a\nb",
      "ünlock",
    ])
      assert.doesNotMatch(bad, OPERATION_RE, JSON.stringify(bad));
  });

  test("operate_device on the real MCP binary: invalid or overlong operations are refused before any request", async () => {
    const m = await startMcp({
      PAYG_PAYMENT_MODE: "mock",
      PAYG_PROVIDER_URL: "http://127.0.0.1:9",
      PAYG_DEVICE_URL: "http://127.0.0.1:9",
      PAYG_MCP_CAPABILITY: "reserve",
      PAYG_MCP_HOME: tempHome(),
    });
    try {
      for (const op of ["..", "event/../unlock", "a//b", "/x", "x/", "a b", "x".repeat(65), `${"ab/".repeat(21)}ab`]) {
        const r = await m.client
          .callTool({ name: "operate_device", arguments: { rentalId: "rnt_x", operation: op } })
          .catch((e: Error) => e);
        const refused = r instanceof Error || (r as { isError?: boolean }).isError === true;
        assert.ok(refused, `refused: ${op}`);
        if (!(r instanceof Error)) assert.match(JSON.stringify(r), /operation|invalid|Invalid/i, op);
      }
      // the original format still reaches the lifecycle (fails only because the rental is unknown)
      const ok = (await m.client.callTool({ name: "operate_device", arguments: { rentalId: "rnt_x", operation: "unlock" } })) as any;
      const env = JSON.parse(ok.content[0].text);
      assert.equal(env.ok, false);
      assert.notEqual(env.code, undefined);
      assert.doesNotMatch(String(env.message), /operation/i);
    } finally {
      await m.close();
    }
  });

  test("mock facilitator: hold-next-settle arming is validated and never holds a refused settle (the hold itself is exercised by drills B and C)", async () => {
    const held: string[] = [];
    const f = await startMockFacilitator({ port: 0, onHeld: (tx) => held.push(tx) });
    try {
      const arm = await fetch(`${f.url}/_mock/hold-next-settle`, { method: "POST", body: JSON.stringify({ count: 1 }) });
      assert.deepEqual(await arm.json(), { armed: 1 });
      const bad = await fetch(`${f.url}/_mock/hold-next-settle`, { method: "POST", body: JSON.stringify({ count: -1 }) });
      assert.equal(bad.status, 400);
      const ev = (await (await fetch(`${f.url}/_mock/evidence`)).json()) as any;
      assert.equal(ev.held, 0);
      // An invalid settle is answered at once (verification precedes the hold).
      const r = await fetch(`${f.url}/settle`, { method: "POST", body: "{}" });
      assert.equal(((await r.json()) as any).success, false);
      assert.deepEqual(held, []);
    } finally {
      await f.close();
    }
  });

  test("composite provider: non-loopback BIND_HOST is refused by the real process (exit 2, no listener)", async () => {
    const cfg = JSON.parse(readFileSync(join(ROOT, "config/composites/event-production.example.json"), "utf8"));
    const port = await freePort();
    const file = join(base, "composite.json");
    writeFileSync(file, JSON.stringify({ ...cfg, port, dbPath: join(base, "c.sqlite") }), { mode: 0o600 });
    const loop = "http://127.0.0.1:9";
    for (const host of ["0.0.0.0", "::", "192.168.1.10", "example.com"]) {
      const r = spawnSync(process.execPath, [...NODE_ARGS, ENTRY.composite], {
        cwd: ROOT,
        env: {
          PATH: process.env.PATH ?? "",
          COMPOSITE_CONFIG: file,
          [cfg.introspectSecretEnv]: "d2-composite-secret-0123456789",
          FACILITATOR_URL: loop,
          ALGOD_URL: loop,
          INDEXER_URL: loop,
          BIND_HOST: host,
        },
        encoding: "utf8",
        timeout: 60_000,
      });
      const line = `${r.stdout}\n${r.stderr}`.split("\n").find((l) => l.includes('"event":"config.refused"'));
      assert.equal(r.status, 2, `${host}: ${r.stderr}`);
      assert.equal(line ? JSON.parse(line).code : null, "BIND_HOST_NOT_LOOPBACK", host);
      // nothing is listening on the configured port
      await assert.rejects(fetch(`http://127.0.0.1:${port}/resources`), host);
    }
  });
});
