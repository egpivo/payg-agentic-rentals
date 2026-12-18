import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { SecretsStore, StoreError } from "../src/secrets-store.ts";
import { ROOT, tempHome } from "./helpers.ts";

const rec = (localId: string, agentRef: string) => ({
  localId,
  agentRef,
  idempotencyKey: `i-${localId}`,
  renterKey: `k-${localId}`.padEnd(43, "x"),
  request: { resourceId: "dev-scope-01", durationSec: 300, payer: "P" },
  status: "pending" as const,
  rentalId: null,
  delivered: false,
  lastError: null,
  createdAt: "t",
  updatedAt: "t",
});

describe("secrets store", () => {
  test("creates dir 0700 and file 0600; agentRef is stable across instances", async () => {
    const home = tempHome();
    const a = await new SecretsStore(home).read();
    assert.equal(statSync(home).mode & 0o777, 0o700);
    assert.equal(statSync(join(home, "secrets.json")).mode & 0o777, 0o600);
    assert.match(a.agentRef, /^mcp-[A-Za-z0-9_-]{22}$/);
    const b = await new SecretsStore(home).read();
    assert.equal(b.agentRef, a.agentRef);
  });

  test("concurrent in-process updates lose no records", async () => {
    const home = tempHome();
    const s1 = new SecretsStore(home);
    const s2 = new SecretsStore(home); // two instances: exercises the lock file, not only the queue
    await Promise.all(
      Array.from({ length: 40 }, (_, i) => (i % 2 ? s1 : s2).update((d) => void d.reservations.push(rec(`r${i}`, d.agentRef)))),
    );
    const d = await s1.read();
    assert.equal(d.reservations.length, 40);
    assert.equal(new Set(d.reservations.map((r) => r.localId)).size, 40);
    assert.deepEqual(
      readdirSync(home).filter((f) => f !== "secrets.json"),
      [],
      "no temp or lock files left",
    );
  });

  test("concurrent updates from 4 OS processes lose no records", async () => {
    const home = tempHome();
    await new SecretsStore(home).read();
    const worker = join(ROOT, "apps/rental-mcp/test/fixtures/store-worker.ts");
    const run = (tag: string) =>
      new Promise<number>((res) => {
        const c = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", "--import", "tsx", worker, home, tag, "15"], {
          cwd: ROOT,
          stdio: "ignore",
        });
        c.on("exit", (code) => res(code ?? -1));
      });
    const codes = await Promise.all(["a", "b", "c", "d"].map(run));
    assert.deepEqual(codes, [0, 0, 0, 0]);
    const d = await new SecretsStore(home).read();
    assert.equal(d.reservations.length, 60);
    assert.equal(new Set(d.reservations.map((r) => r.localId)).size, 60);
  });

  test("insecure permissions are refused (directory and file)", async () => {
    const home = tempHome();
    await new SecretsStore(home).read();
    chmodSync(join(home, "secrets.json"), 0o644);
    await assert.rejects(new SecretsStore(home).read(), (e: unknown) => e instanceof StoreError && e.code === "SECRETS_INSECURE");
    chmodSync(join(home, "secrets.json"), 0o600);
    chmodSync(home, 0o755);
    await assert.rejects(new SecretsStore(home).read(), (e: unknown) => e instanceof StoreError && e.code === "SECRETS_INSECURE");
  });

  test("a corrupt file is refused and never overwritten", async () => {
    const home = tempHome();
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "secrets.json"), "{not json", { mode: 0o600 });
    await assert.rejects(
      new SecretsStore(home).update((d) => void d.reservations.push(rec("x", d.agentRef))),
      (e: unknown) => e instanceof StoreError && e.code === "SECRETS_CORRUPT",
    );
    assert.equal(readFileSync(join(home, "secrets.json"), "utf8"), "{not json");
  });

  test("a stale lock left by a crashed process is broken; a live one times out", async () => {
    const home = tempHome();
    await new SecretsStore(home).read();
    writeFileSync(join(home, "secrets.lock"), "dead", { mode: 0o600 });
    await assert.rejects(
      new SecretsStore(home, { lockTimeoutMs: 100, staleLockMs: 60_000 }).update(() => {}),
      (e: unknown) => e instanceof StoreError && e.code === "SECRETS_LOCK_TIMEOUT",
    );
    await new SecretsStore(home, { lockTimeoutMs: 1000, staleLockMs: 0 }).update(() => {});
  });

  test("a failed write leaves the previous file intact", async () => {
    const home = tempHome();
    const s = new SecretsStore(home);
    await s.update((d) => void d.reservations.push(rec("keep", d.agentRef)));
    const before = readFileSync(join(home, "secrets.json"), "utf8");
    chmodSync(home, 0o500); // cannot create the temp file
    try {
      await assert.rejects(
        s.update((d) => void d.reservations.push(rec("lost", d.agentRef))),
        (e: unknown) => e instanceof StoreError,
      );
    } finally {
      chmodSync(home, 0o700);
    }
    assert.equal(readFileSync(join(home, "secrets.json"), "utf8"), before);
  });
});
