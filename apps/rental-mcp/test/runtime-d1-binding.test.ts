// Task 010.1 final review, Fix 1: in mock mode the provider-side processes listen on 127.0.0.1 only.
// The real rental-server, device-sim and mock facilitator are spawned; the listening address comes
// from each process's own server.address() in its ready line and, where lsof exists, from the OS.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, test } from "node:test";
import { bindHost, SettlementConfigError } from "@payg/rental-server";
import { newKey } from "../../rental-server/test/helpers.ts";
import { privateTempDir, ROOT } from "./helpers.ts";
import { child, DEVICE_MAIN, FACILITATOR_MAIN, freePort, NODE_ARGS, SECRET, SERVER_MAIN } from "./runtime-helpers.ts";

/** Listening sockets of a pid according to the OS (null if lsof is unavailable). */
function osListeners(pid: number): string[] | null {
  const r = spawnSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" });
  if (r.error) return null;
  return r.stdout
    .split("\n")
    .filter((l) => l.startsWith("n"))
    .map((l) => l.slice(1));
}

describe("D1 final review, Fix 1: loopback-only listening addresses", () => {
  test("rental-server, device-sim and mock facilitator listen on 127.0.0.1 (never 0.0.0.0 / ::)", async () => {
    const dir = privateTempDir("payg-d1b-");
    const fac = child(FACILITATOR_MAIN, { MOCK_FACILITATOR_PORT: "0" });
    try {
      const facUrl = JSON.parse(await fac.waitFor(/"event":"mock_facilitator\.start"/)).url as string;
      assert.match(facUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
      const port = await freePort();
      const server = child(SERVER_MAIN, {
        PROVIDER_ADDRESS: newKey().address,
        INTROSPECT_SECRET: SECRET,
        DB_PATH: join(dir, "p.sqlite"),
        PORT: String(port),
        FACILITATOR_URL: facUrl,
        ALGOD_URL: facUrl,
        INDEXER_URL: facUrl,
      });
      const devPort = await freePort();
      const device = child(DEVICE_MAIN, {
        RENTAL_SERVER_URL: `http://127.0.0.1:${port}`,
        INTROSPECT_SECRET: SECRET,
        PORT: String(devPort),
      });
      try {
        const start = JSON.parse(await server.waitFor(/"event":"server\.start"/));
        assert.deepEqual([start.address, start.port], ["127.0.0.1", port]);
        const devLine = await device.waitFor(/listening on/);
        assert.match(devLine, new RegExp(`listening on 127\\.0\\.0\\.1:${devPort}$`));
        for (const [c, p] of [
          [server, port],
          [device, devPort],
        ] as const) {
          const l = c.pid ? osListeners(c.pid) : null;
          if (l === null) continue; // no lsof on this host: the ready line above is the evidence
          assert.deepEqual(l, [`127.0.0.1:${p}`]);
        }
        const fl = fac.pid ? osListeners(fac.pid) : null;
        if (fl !== null) assert.deepEqual(fl, [facUrl.replace("http://", "")]);
      } finally {
        await device.stop();
        await server.stop();
      }
    } finally {
      await fac.stop();
    }
  });

  test("a non-loopback BIND_HOST is refused at startup (rental-server, device-sim)", () => {
    const loop = "http://127.0.0.1:9";
    const run = (entry: string, env: Record<string, string>) => {
      const r = spawnSync(process.execPath, [...NODE_ARGS, entry], {
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? "", ...env },
        encoding: "utf8",
        timeout: 60_000,
      });
      const line = `${r.stdout}\n${r.stderr}`.split("\n").find((l) => l.includes('"event":"config.refused"'));
      return [r.status, line ? JSON.parse(line).code : null];
    };
    for (const host of ["0.0.0.0", "::", "192.168.1.10"]) {
      const server = run(SERVER_MAIN, {
        PROVIDER_ADDRESS: newKey().address,
        INTROSPECT_SECRET: SECRET,
        DB_PATH: join(privateTempDir("payg-d1b-"), "x.sqlite"),
        PORT: "0",
        FACILITATOR_URL: loop,
        ALGOD_URL: loop,
        INDEXER_URL: loop,
        BIND_HOST: host,
      });
      assert.deepEqual(server, [2, "BIND_HOST_NOT_LOOPBACK"], host);
      assert.deepEqual(run(DEVICE_MAIN, { INTROSPECT_SECRET: SECRET, PORT: "0", BIND_HOST: host }), [2, "BIND_HOST_NOT_LOOPBACK"], host);
    }
  });

  test("bindHost: default 127.0.0.1, loopback only", () => {
    assert.equal(bindHost({}), "127.0.0.1");
    assert.equal(bindHost({ BIND_HOST: "127.0.0.2" }), "127.0.0.2");
    assert.equal(bindHost({ BIND_HOST: "::1" }), "::1");
    for (const bad of ["0.0.0.0", "::", "10.0.0.1", "example.com"])
      assert.throws(() => bindHost({ BIND_HOST: bad }), SettlementConfigError);
  });
});
