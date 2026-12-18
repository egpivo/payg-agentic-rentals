import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { DIR_FSYNC_UNSUPPORTED, fsyncDirectory, SecretsStore, StoreError } from "../src/secrets-store.ts";
import { deadPid, ROOT, tempHome } from "./helpers.ts";

const A = "http://127.0.0.1:1111";
const B = "https://provider-b.example.com";
const worker = join(ROOT, "apps/rental-mcp/test/fixtures/store-worker.ts");
const runWorker = (...args: string[]) =>
  new Promise<{ code: number; out: string }>((res) => {
    const c = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", "--import", "tsx", worker, ...args], { cwd: ROOT });
    let out = "";
    c.stdout.on("data", (d) => {
      out += d;
    });
    c.on("exit", (code) => res({ code: code ?? -1, out }));
  });
const rec = (requestId: string, agentRef: string, providerUrl = A) => ({
  requestId,
  providerUrl,
  agentRef,
  idempotencyKey: `i-${requestId}`,
  renterKey: `k-${requestId}`.padEnd(43, "x"),
  request: { resourceId: "dev-scope-01", durationSec: 300, payer: "P" },
  status: "pending" as const,
  result: null,
  lastError: null,
  createdAt: "t",
  updatedAt: "t",
});
const isCode = (code: string) => (e: unknown) => e instanceof StoreError && e.code === code;

describe("secrets store", () => {
  test("creates dir 0700 and file 0600, bound to the provider; agentRef is stable", async () => {
    const home = tempHome();
    const a = await new SecretsStore(home, A).read();
    assert.equal(statSync(home).mode & 0o777, 0o700);
    assert.equal(statSync(join(home, "secrets.json")).mode & 0o777, 0o600);
    assert.equal(a.providerUrl, A);
    assert.match(a.agentRef, /^mcp-[A-Za-z0-9_-]{22}$/);
    assert.equal((await new SecretsStore(home, A).read()).agentRef, a.agentRef);
  });

  test("a store bound to provider A is refused for provider B (and left untouched)", async () => {
    const home = tempHome();
    await new SecretsStore(home, A).update((d) => void d.reservations.push(rec("r1", d.agentRef)));
    const before = readFileSync(join(home, "secrets.json"), "utf8");
    await assert.rejects(new SecretsStore(home, B).read(), isCode("SECRETS_PROVIDER_MISMATCH"));
    await assert.rejects(
      new SecretsStore(home, B).update(() => {}),
      isCode("SECRETS_PROVIDER_MISMATCH"),
    );
    assert.equal(readFileSync(join(home, "secrets.json"), "utf8"), before);
  });

  test("a record bound to another provider inside the store is refused", async () => {
    const home = tempHome();
    const s = new SecretsStore(home, A);
    await s.read();
    const f = join(home, "secrets.json");
    const d = JSON.parse(readFileSync(f, "utf8"));
    d.reservations.push(rec("x", d.agentRef, B));
    writeFileSync(f, JSON.stringify(d), { mode: 0o600 });
    await assert.rejects(s.read(), isCode("SECRETS_PROVIDER_MISMATCH"));
  });

  test("an unbound store from the earlier format is refused, not migrated", async () => {
    const home = tempHome();
    mkdirSync(home, { mode: 0o700 });
    const old = JSON.stringify({ version: 1, agentRef: "mcp-x", reservations: [] });
    writeFileSync(join(home, "secrets.json"), old, { mode: 0o600 });
    await assert.rejects(
      new SecretsStore(home, A).update(() => {}),
      isCode("SECRETS_UNBOUND"),
    );
    assert.equal(readFileSync(join(home, "secrets.json"), "utf8"), old);
  });

  test("onLoad sees every record read from disk, including records written by another instance", async () => {
    const home = tempHome();
    const seen = new Set<string>();
    const mine = new SecretsStore(home, A, {
      onLoad: (d) => {
        for (const r of d.reservations) seen.add(r.renterKey);
      },
    });
    await mine.read();
    await new SecretsStore(home, A).update((d) => void d.reservations.push(rec("other", d.agentRef)));
    await mine.read();
    assert.ok(seen.has(rec("other", "").renterKey));
  });

  test("concurrent in-process updates (two instances) lose no records; nothing left behind", async () => {
    const home = tempHome();
    const s1 = new SecretsStore(home, A);
    const s2 = new SecretsStore(home, A);
    await Promise.all(
      Array.from({ length: 40 }, (_, i) => (i % 2 ? s1 : s2).update((d) => void d.reservations.push(rec(`r${i}`, d.agentRef)))),
    );
    const d = await s1.read();
    assert.equal(new Set(d.reservations.map((r) => r.requestId)).size, 40);
    assert.deepEqual(
      readdirSync(home).filter((f) => f !== "secrets.json"),
      [],
    );
  });

  test("concurrent lock acquisition from 4 OS processes loses no records", async () => {
    const home = tempHome();
    await new SecretsStore(home, A).read();
    const res = await Promise.all(["a", "b", "c", "d"].map((t) => runWorker("append", home, A, t, "15")));
    assert.deepEqual(
      res.map((r) => r.code),
      [0, 0, 0, 0],
    );
    const d = await new SecretsStore(home, A).read();
    assert.equal(new Set(d.reservations.map((r) => r.requestId)).size, 60);
  });

  test("stale lock (owner process gone): every contender fails closed; nobody deletes it", async () => {
    const home = tempHome();
    await new SecretsStore(home, A).read();
    const lock = join(home, "secrets.lock");
    const stale = JSON.stringify({ pid: await deadPid(), host: hostname(), token: "dead" });
    writeFileSync(lock, stale, { mode: 0o600 });
    const outs = await Promise.all([runWorker("lock", home, A), runWorker("lock", home, A), runWorker("lock", home, A)]);
    assert.deepEqual(
      outs.map((o) => o.out),
      ["SECRETS_LOCK_STALE", "SECRETS_LOCK_STALE", "SECRETS_LOCK_STALE"],
    );
    await assert.rejects(
      new SecretsStore(home, A).update(() => {}),
      isCode("SECRETS_LOCK_STALE"),
    );
    assert.equal(readFileSync(lock, "utf8"), stale);
  });

  test("a live or unreadable lock is waited for, then times out; it is never removed", async () => {
    const home = tempHome();
    await new SecretsStore(home, A).read();
    const lock = join(home, "secrets.lock");
    for (const content of [JSON.stringify({ pid: process.pid, host: hostname(), token: "live" }), "garbage"]) {
      writeFileSync(lock, content, { mode: 0o600 });
      await assert.rejects(
        new SecretsStore(home, A, { lockTimeoutMs: 100 }).update(() => {}),
        isCode("SECRETS_LOCK_TIMEOUT"),
      );
      assert.equal(readFileSync(lock, "utf8"), content);
    }
  });

  test("release removes only the caller's own lock", async () => {
    const home = tempHome();
    const s = new SecretsStore(home, A);
    await s.read();
    const lock = join(home, "secrets.lock");
    const foreign = JSON.stringify({ pid: process.pid, host: hostname(), token: "someone-else" });
    // while we hold the lock, simulate a foreign owner's content; our release must not remove it
    await s.update(() => writeFileSync(lock, foreign));
    assert.equal(readFileSync(lock, "utf8"), foreign);
  });

  test("insecure permissions or another owner are refused", async () => {
    const home = tempHome();
    await new SecretsStore(home, A).read();
    chmodSync(join(home, "secrets.json"), 0o644);
    await assert.rejects(new SecretsStore(home, A).read(), isCode("SECRETS_INSECURE"));
    chmodSync(join(home, "secrets.json"), 0o600);
    chmodSync(home, 0o755);
    await assert.rejects(new SecretsStore(home, A).read(), isCode("SECRETS_INSECURE"));
    chmodSync(home, 0o700);
    const real = process.getuid;
    process.getuid = () => (real?.() ?? 0) + 1;
    try {
      await assert.rejects(new SecretsStore(home, A).read(), isCode("SECRETS_INSECURE"));
    } finally {
      process.getuid = real;
    }
  });

  test("a corrupt file is refused and never overwritten; a failed write keeps the old file", async () => {
    const home = tempHome();
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "secrets.json"), "{not json", { mode: 0o600 });
    await assert.rejects(
      new SecretsStore(home, A).update(() => {}),
      isCode("SECRETS_CORRUPT"),
    );
    assert.equal(readFileSync(join(home, "secrets.json"), "utf8"), "{not json");

    const home2 = tempHome();
    const s = new SecretsStore(home2, A);
    await s.update((d) => void d.reservations.push(rec("keep", d.agentRef)));
    const before = readFileSync(join(home2, "secrets.json"), "utf8");
    chmodSync(home2, 0o500);
    try {
      await assert.rejects(
        s.update((d) => void d.reservations.push(rec("lost", d.agentRef))),
        (e: unknown) => e instanceof StoreError,
      );
    } finally {
      chmodSync(home2, 0o700);
    }
    assert.equal(readFileSync(join(home2, "secrets.json"), "utf8"), before);
  });

  describe("directory fsync (Task 005.2.2)", () => {
    const failing = (code: string) => async () => {
      throw Object.assign(new Error(code), { code });
    };

    test("real directory fsync succeeds on this platform", async () => {
      assert.ok(["linux", "darwin"].includes(process.platform));
      const home = tempHome();
      await new SecretsStore(home, A).read(); // default implementation, end to end
      await fsyncDirectory(home); // and directly: must not throw on macOS or the Linux CI runner
    });

    test("only EINVAL (verified 'unsupported') is tolerated", async () => {
      assert.deepEqual([...DIR_FSYNC_UNSUPPORTED], ["EINVAL"]);
      const home = tempHome();
      const s = new SecretsStore(home, A, { syncDir: failing("EINVAL") });
      await s.update((d) => void d.reservations.push(rec("kept", d.agentRef)));
      assert.equal((await new SecretsStore(home, A).read()).reservations[0].requestId, "kept");
    });

    for (const code of ["EPERM", "EACCES", "EBADF", "EIO", "ENOSPC", "EDQUOT", "EROFS", "ENOTSUP", "EISDIR", "ENOENT", "EUNKNOWN"]) {
      test(`${code} from directory fsync fails closed with SECRETS_IO`, async () => {
        const s = new SecretsStore(tempHome(), A, { syncDir: failing(code) });
        await assert.rejects(
          s.update((d) => void d.reservations.push(rec("x", d.agentRef))),
          isCode("SECRETS_IO"),
        );
      });
    }

    test("an error without a code fails closed", async () => {
      const s = new SecretsStore(tempHome(), A, {
        syncDir: async () => {
          throw new Error("boom");
        },
      });
      await assert.rejects(
        s.update(() => {}),
        isCode("SECRETS_IO"),
      );
    });

    test("permissions are still enforced and the write stays atomic when fsync is tolerated", async () => {
      const home = tempHome();
      const s = new SecretsStore(home, A, { syncDir: failing("EINVAL") });
      await s.update((d) => void d.reservations.push(rec("a", d.agentRef)));
      assert.equal(statSync(home).mode & 0o777, 0o700);
      assert.equal(statSync(join(home, "secrets.json")).mode & 0o777, 0o600);
      assert.deepEqual(
        readdirSync(home).filter((f) => f !== "secrets.json"),
        [],
      );
      chmodSync(join(home, "secrets.json"), 0o640);
      await assert.rejects(s.read(), isCode("SECRETS_INSECURE"));
    });

    test("unsupported platforms are refused", async () => {
      const real = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
      Object.defineProperty(process, "platform", { value: "win32" });
      try {
        await assert.rejects(new SecretsStore(tempHome(), A).read(), isCode("SECRETS_INSECURE"));
      } finally {
        Object.defineProperty(process, "platform", real);
      }
    });
  });
});
