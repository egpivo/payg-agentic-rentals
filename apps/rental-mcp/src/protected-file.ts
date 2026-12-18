// Owner-only JSON file with an owner-only lock (Tasks 005.2–005.2.2, extracted in 005.3 so the
// secrets store and the payment journal share one implementation):
// - directory 0700 and file 0600, both owned by the current user; anything looser is refused
// - atomic writes: temp file (0600) → fsync → rename → fsync(dir); see DIR_FSYNC_UNSUPPORTED
// - cross-process lock file created with O_EXCL, removed only by its owner; a lock whose owner
//   is gone is NOT taken over (SECRETS_LOCK_STALE, manual removal)
// Error codes keep their SECRETS_* names for every protected file.
import { randomBytes } from "node:crypto";
import { constants as FS } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rename, rm, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export type StoreErrorCode =
  | "SECRETS_INSECURE"
  | "SECRETS_CORRUPT"
  | "SECRETS_UNBOUND"
  | "SECRETS_PROVIDER_MISMATCH"
  | "SECRETS_LOCK_TIMEOUT"
  | "SECRETS_LOCK_STALE"
  | "SECRETS_IO";

export class StoreError extends Error {
  constructor(
    readonly code: StoreErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const LockOwner = z.strictObject({ pid: z.number().int(), host: z.string(), token: z.string() });
const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
};
/**
 * Supported platforms: Linux and macOS (POSIX permissions and ownership are required by the
 * checks above; Windows is refused).
 *
 * Directory fsync after rename, per platform (Task 005.2.2):
 * - Linux fsync(2): EINVAL = "fd is bound to a special file which does not support
 *   synchronization" (some filesystems for directories). This is the only code meaning
 *   "unsupported". EBADF, EIO, ENOSPC, EDQUOT, EROFS, EPERM… are real failures.
 * - macOS fsync(2): EINVAL = "fildes refers to a file type that does not support this
 *   operation". EBADF and EIO are real failures. ENOTSUP is only documented for F_FULLFSYNC,
 *   which Node does not use. A regular directory fsync succeeds (verified on Darwin 27 and on
 *   the Linux CI runner by the test "real directory fsync").
 * - EISDIR is returned when opening a directory for writing; this code opens it O_RDONLY, so it
 *   cannot mean "unsupported" here. EPERM/EACCES are permission problems.
 * So only EINVAL from fsync itself is tolerated; everything else, including failing to open the
 * directory, is SECRETS_IO.
 */
export const DIR_FSYNC_UNSUPPORTED: ReadonlySet<string> = new Set(["EINVAL"]);
const SUPPORTED_PLATFORMS = new Set(["linux", "darwin"]);

/** Default: open the directory read-only and fsync it. */
export async function fsyncDirectory(dir: string): Promise<void> {
  const dh = await open(dir, FS.O_RDONLY);
  try {
    await dh.sync();
  } finally {
    await dh.close();
  }
}

export interface ProtectedFileOptions {
  lockTimeoutMs?: number;
  /** Directory fsync implementation; injectable for tests. */
  syncDir?: (dir: string) => Promise<void>;
}

export interface ProtectedFileCodec<T> {
  /** Human label used in error messages, e.g. "secrets file". */
  label: string;
  /** Validate parsed JSON (throw StoreError on any problem). */
  decode(raw: unknown): T;
  /** Validate before writing (throw on any problem). */
  encode(data: T): T;
  /** Initial content when the file does not exist yet. */
  create(): T;
}

export class ProtectedJsonFile<T> {
  readonly file: string;
  readonly lockFile: string;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly lockTimeoutMs: number;

  constructor(
    readonly dir: string,
    /** Base name: "<name>.json" and "<name>.lock". */
    readonly name: string,
    private readonly codec: ProtectedFileCodec<T>,
    private readonly opts: ProtectedFileOptions = {},
  ) {
    this.file = join(dir, `${name}.json`);
    this.lockFile = join(dir, `${name}.lock`);
    this.lockTimeoutMs = opts.lockTimeoutMs ?? 10_000;
  }

  private checkOwnerAndMode(st: { uid: number; mode: number }, what: string, mode: number) {
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new StoreError("SECRETS_INSECURE", `${what} is owned by another user`);
    }
    if ((st.mode & 0o077) !== 0) throw new StoreError("SECRETS_INSECURE", `${what} must be ${mode.toString(8).padStart(4, "0")}`);
  }

  async ensureDir() {
    if (!SUPPORTED_PLATFORMS.has(process.platform)) {
      throw new StoreError("SECRETS_INSECURE", `unsupported platform ${process.platform}: POSIX permissions are required`);
    }
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const st = await lstat(this.dir);
      if (!st.isDirectory()) throw new StoreError("SECRETS_INSECURE", "secrets path is not a directory");
      this.checkOwnerAndMode(st, "secrets directory", 0o700);
    } catch (e) {
      if (e instanceof StoreError) throw e;
      throw new StoreError("SECRETS_IO", "cannot create secrets directory");
    }
  }

  private async readUnlocked(): Promise<T | null> {
    let text: string;
    const label = this.codec.label;
    try {
      const st = await lstat(this.file);
      if (!st.isFile()) throw new StoreError("SECRETS_INSECURE", `${label} is not a regular file`);
      this.checkOwnerAndMode(st, label, 0o600);
      text = await readFile(this.file, "utf8");
    } catch (e) {
      if (e instanceof StoreError) throw e;
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new StoreError("SECRETS_IO", `cannot read ${label}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new StoreError("SECRETS_CORRUPT", `${label} is not valid JSON`);
    }
    return this.codec.decode(parsed);
  }

  private async writeAtomic(data: T) {
    const tmp = join(this.dir, `.${this.name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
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
    } catch {
      await rm(tmp, { force: true }).catch(() => {});
      throw new StoreError("SECRETS_IO", `cannot write ${this.codec.label}`);
    }
    // Persist the rename. Only a verified "unsupported" code is tolerated (see
    // DIR_FSYNC_UNSUPPORTED); anything else fails closed. The rename has already happened, so the
    // new content may be visible; callers treat SECRETS_IO as "not persisted" and send nothing.
    try {
      await (this.opts.syncDir ?? fsyncDirectory)(this.dir);
    } catch (e) {
      if (!DIR_FSYNC_UNSUPPORTED.has((e as NodeJS.ErrnoException).code ?? "")) {
        throw new StoreError("SECRETS_IO", `cannot make the ${this.codec.label} write durable (directory fsync failed)`);
      }
    }
  }

  private async acquireLock(): Promise<() => Promise<void>> {
    const deadline = Date.now() + this.lockTimeoutMs;
    const owner = { pid: process.pid, host: hostname(), token: randomBytes(12).toString("hex") };
    const mine = JSON.stringify(owner);
    for (;;) {
      try {
        const fh = await open(this.lockFile, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600);
        try {
          await fh.writeFile(mine);
          await fh.sync();
        } finally {
          await fh.close();
        }
        // Nobody else ever deletes a lock, so the owner's check-then-unlink cannot race.
        return async () => {
          const cur = await readFile(this.lockFile, "utf8").catch(() => null);
          if (cur === mine) await unlink(this.lockFile).catch(() => {});
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new StoreError("SECRETS_IO", "cannot create lock file");
      }
      // Diagnose, never take over: a lock whose owner process is gone (same host) fails closed.
      const text = await readFile(this.lockFile, "utf8").catch(() => null);
      if (text !== null) {
        let o: z.infer<typeof LockOwner> | null = null;
        try {
          o = LockOwner.parse(JSON.parse(text));
        } catch {
          o = null; // being written, or foreign content: treat as held
        }
        if (o && o.host === hostname() && !pidAlive(o.pid)) {
          throw new StoreError(
            "SECRETS_LOCK_STALE",
            `${this.name} lock is held by process ${o.pid}, which is not running; remove ${this.lockFile} manually after making sure no rental MCP is running`,
          );
        }
      }
      if (Date.now() > deadline) throw new StoreError("SECRETS_LOCK_TIMEOUT", `${this.codec.label} is locked by another process`);
      await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 20)));
    }
  }

  /** Serialized read-modify-write. `fn` mutates `data`; the result is written atomically. */
  update<R>(fn: (data: T) => R): Promise<R> {
    const run = async () => {
      await this.ensureDir();
      const release = await this.acquireLock();
      try {
        const data = (await this.readUnlocked()) ?? this.codec.create();
        const result = fn(data);
        await this.writeAtomic(this.codec.encode(data));
        return result;
      } finally {
        await release();
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  /** Snapshot of an existing file, or null if it does not exist (never creates it). */
  async readExisting(): Promise<T | null> {
    await this.ensureDir();
    return this.readUnlocked();
  }

  /** Consistent snapshot (writes are atomic renames). Creates the file if absent. */
  async read(): Promise<T> {
    await this.ensureDir();
    const d = await this.readUnlocked();
    if (d) return d;
    return this.update((x) => x);
  }
}
