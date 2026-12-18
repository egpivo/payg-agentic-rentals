// Local secrets store: ~/.payg-rental/secrets.json (Task 005.2).
// - directory 0700, file 0600; a store with looser permissions is refused (fail closed)
// - atomic writes: temp file (0600) in the same directory → fsync → rename → fsync(dir)
// - safe concurrent access: an in-process queue plus a cross-process lock file (O_EXCL)
//   around every read-modify-write
// The file is permission-restricted, not encrypted.
import { randomBytes } from "node:crypto";
import { constants as FS } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

export const ReservationRequest = z.strictObject({
  resourceId: z.string().min(1).max(128),
  durationSec: z.number().int().positive(),
  payer: z.string().min(1).max(64),
});
export type ReservationRequest = z.infer<typeof ReservationRequest>;

/**
 * Lifecycle of a local reservation record:
 * - pending:  credentials + request persisted; outcome unknown (never sent, or response lost)
 * - reserved: provider confirmed (201, or 200 duplicateOf); rentalId known
 * - rejected: provider definitively refused this exact request (e.g. OCCUPIED); nothing was created
 * - conflict: provider says the idempotencyKey belongs to different credentials/arguments;
 *             needs a human; credentials are kept, never regenerated
 */
export const ReservationRecord = z.strictObject({
  localId: z.string(),
  agentRef: z.string(),
  idempotencyKey: z.string(),
  renterKey: z.string(),
  request: ReservationRequest,
  status: z.enum(["pending", "reserved", "rejected", "conflict"]),
  rentalId: z.string().nullable(),
  /** false until the result has been returned to the caller (recovered reservations start false). */
  delivered: z.boolean(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ReservationRecord = z.infer<typeof ReservationRecord>;

export const StoreData = z.strictObject({
  version: z.literal(1),
  agentRef: z.string().min(1).max(64),
  reservations: z.array(ReservationRecord),
});
export type StoreData = z.infer<typeof StoreData>;

export class StoreError extends Error {
  constructor(
    readonly code: "SECRETS_INSECURE" | "SECRETS_CORRUPT" | "SECRETS_LOCK_TIMEOUT" | "SECRETS_IO",
    message: string,
  ) {
    super(message);
  }
}

export interface StoreOptions {
  lockTimeoutMs?: number;
  staleLockMs?: number;
}

const newAgentRef = () => `mcp-${randomBytes(16).toString("base64url")}`;

export class SecretsStore {
  readonly dir: string;
  readonly file: string;
  private readonly lockFile: string;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;

  constructor(home: string, opts: StoreOptions = {}) {
    this.dir = home;
    this.file = join(home, "secrets.json");
    this.lockFile = join(home, "secrets.lock");
    this.lockTimeoutMs = opts.lockTimeoutMs ?? 10_000;
    this.staleLockMs = opts.staleLockMs ?? 60_000;
  }

  /** Create the directory (0700) if needed and refuse a directory or file others can access. */
  private async ensureDir() {
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const st = await lstat(this.dir);
      if (!st.isDirectory()) throw new StoreError("SECRETS_INSECURE", "secrets path is not a directory");
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
        throw new StoreError("SECRETS_INSECURE", "secrets directory is owned by another user");
      }
      if ((st.mode & 0o077) !== 0)
        throw new StoreError("SECRETS_INSECURE", "secrets directory must not be accessible by group/others (0700)");
    } catch (e) {
      if (e instanceof StoreError) throw e;
      throw new StoreError("SECRETS_IO", "cannot create secrets directory");
    }
  }

  private async readUnlocked(): Promise<StoreData | null> {
    let text: string;
    try {
      const st = await lstat(this.file);
      if (!st.isFile()) throw new StoreError("SECRETS_INSECURE", "secrets file is not a regular file");
      if ((st.mode & 0o077) !== 0) throw new StoreError("SECRETS_INSECURE", "secrets file must be 0600");
      text = await readFile(this.file, "utf8");
    } catch (e) {
      if (e instanceof StoreError) throw e;
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new StoreError("SECRETS_IO", "cannot read secrets file");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new StoreError("SECRETS_CORRUPT", "secrets file is not valid JSON");
    }
    const r = StoreData.safeParse(parsed);
    if (!r.success) throw new StoreError("SECRETS_CORRUPT", "secrets file has an unexpected shape");
    return r.data;
  }

  private async writeAtomic(data: StoreData) {
    const tmp = join(this.dir, `.secrets.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      const fh = await open(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600);
      try {
        await fh.writeFile(`${JSON.stringify(data, null, 2)}\n`, "utf8");
        await fh.sync();
      } finally {
        await fh.close();
      }
      await chmod(tmp, 0o600); // independent of umask
      await rename(tmp, this.file);
      const dh = await open(this.dir, FS.O_RDONLY);
      try {
        await dh.sync().catch(() => {}); // not supported on every platform/filesystem
      } finally {
        await dh.close();
      }
    } catch {
      await rm(tmp, { force: true }).catch(() => {});
      throw new StoreError("SECRETS_IO", "cannot write secrets file");
    }
  }

  private async acquireLock(): Promise<() => Promise<void>> {
    const deadline = Date.now() + this.lockTimeoutMs;
    const token = `${process.pid}:${randomBytes(8).toString("hex")}`;
    for (;;) {
      try {
        const fh = await open(this.lockFile, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600);
        await fh.writeFile(token);
        await fh.close();
        return async () => {
          // Remove only our own lock.
          const cur = await readFile(this.lockFile, "utf8").catch(() => null);
          if (cur === token) await unlink(this.lockFile).catch(() => {});
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new StoreError("SECRETS_IO", "cannot create lock file");
      }
      // A lock left by a crashed process is broken after staleLockMs.
      const st = await stat(this.lockFile).catch(() => null);
      if (st && Date.now() - st.mtimeMs > this.staleLockMs) {
        await unlink(this.lockFile).catch(() => {});
        continue;
      }
      if (Date.now() > deadline) throw new StoreError("SECRETS_LOCK_TIMEOUT", "secrets store is locked by another process");
      await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 20)));
    }
  }

  /** Serialized read-modify-write. `fn` mutates `data`; the result is written atomically. */
  update<T>(fn: (data: StoreData) => T): Promise<T> {
    const run = async () => {
      await this.ensureDir();
      const release = await this.acquireLock();
      try {
        const data = (await this.readUnlocked()) ?? { version: 1 as const, agentRef: newAgentRef(), reservations: [] };
        const result = fn(data);
        await this.writeAtomic(StoreData.parse(data));
        return result;
      } finally {
        await release();
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  /** Consistent snapshot (writes are atomic renames, so no lock is needed to read). */
  async read(): Promise<StoreData> {
    await this.ensureDir();
    const d = await this.readUnlocked();
    if (d) return d;
    return this.update((x) => x); // initialize (creates the stable agentRef)
  }
}
