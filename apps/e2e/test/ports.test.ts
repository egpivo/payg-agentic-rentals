import assert from "node:assert/strict";
import { createServer } from "node:net";
import { describe, test } from "node:test";
import { createPortAllocator, probeEphemeralPort } from "../src/ports.ts";
import { freePort } from "../src/topology.ts";

describe("port allocation: no port is handed out twice within one allocator (topology)", () => {
  test("a probe that repeats ports never yields a duplicate", async () => {
    // The OS may return a just-released port again; simulate that deterministically.
    const seq = [35503, 35503, 41000, 35503, 41000, 41000, 42000, 35503, 43000];
    let i = 0;
    const alloc = createPortAllocator(async () => seq[i++]);
    const got = [await alloc(), await alloc(), await alloc(), await alloc()];
    assert.deepEqual(got, [35503, 41000, 42000, 43000]);
    assert.equal(i, seq.length, "re-probed on every repeat");
    assert.deepEqual([...alloc.allocated].sort(), [...got].sort());
  });

  test("concurrent allocations are distinct too", async () => {
    let n = 0;
    const alloc = createPortAllocator(async () => 50000 + (n++ % 3)); // 50000,50001,50002,50000,...
    const got = await Promise.all([alloc(), alloc(), alloc()]);
    assert.equal(new Set(got).size, 3);
  });

  test("gives up loudly instead of returning a duplicate", async () => {
    const alloc = createPortAllocator(async () => 35503, 5);
    assert.equal(await alloc(), 35503);
    await assert.rejects(alloc(), /no unused port after 5 probes/);
  });

  test("the topology allocator (real OS probes) returns distinct, bindable loopback ports", async () => {
    const ports = [];
    for (let k = 0; k < 40; k++) ports.push(await freePort());
    assert.equal(new Set(ports).size, ports.length);
    for (const p of ports) assert.ok(p > 0 && p < 65536);
    const p = await probeEphemeralPort();
    const s = createServer();
    await new Promise<void>((r, j) => s.once("error", j).listen(p, "127.0.0.1", () => r()));
    await new Promise<void>((r) => s.close(() => r()));
  });
});
