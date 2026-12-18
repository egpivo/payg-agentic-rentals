// Local secrets store: ~/.payg-rental/secrets.json (Tasks 005.2, 005.2.1).
// - bound to ONE normalized provider URL; a store for another provider, or an unbound store from
//   an earlier format, is refused before any request (no silent migration)
// - directory 0700 and file 0600, both owned by the current user; anything looser is refused
// - atomic writes: temp file (0600) → fsync → rename → fsync(dir); durability errors are errors
// - cross-process lock file created with O_EXCL. A lock is only ever removed by its owner.
//   A lock whose owner is gone is NOT taken over automatically: the store fails closed
//   (SECRETS_LOCK_STALE) and the lock file must be removed manually (see README).
// The file is permission-restricted, not encrypted.
import { randomBytes } from "node:crypto";
import { constants as FS } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rename, rm, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const ReservationRequest = z.strictObject({
  resourceId: z.string().min(1).max(128),
  durationSec: z.number().int().positive(),
  payer: z.string().min(1).max(64),
});
export type ReservationRequest = z.infer<typeof ReservationRequest>;

export const ReservationSummary = z.strictObject({
  rentalId: z.string(),
  state: z.string(),
  amount: z.string(),
  payTo: z.string(),
  asset: z.strictObject({ network: z.string(), asaId: z.string(), decimals: z.number().int() }),
  holdUntil: z.number().int(),
});
export type ReservationSummary = z.infer<typeof ReservationSummary>;

/**
 * One record per caller-supplied requestId.
 * - pending:  credentials + request persisted; outcome unknown (never sent, lost, or uncertain)
 * - reserved: provider confirmed; terminal (never regresses)
 * - rejected: provider definitively refused this exact request with a known code; nothing created
 * - conflict: provider says the idempotencyKey is bound to other credentials/arguments; needs a human
 */
export const ReservationRecord = z.strictObject({
  requestId: z.string(),
  providerUrl: z.string(),
  agentRef: z.string(),
  idempotencyKey: z.string(),
  renterKey: z.string(),
  request: ReservationRequest,
  status: z.enum(["pending", "reserved", "rejected", "conflict"]),
  result: ReservationSummary.nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ReservationRecord = z.infer<typeof ReservationRecord>;

export const StoreData = z.strictObject({
  version: z.literal(2),
  providerUrl: z.string().min(1),
  agentRef: z.string().min(1).max(64),
  reservations: z.array(ReservationRecord),
});
export type StoreData = z.infer<typeof StoreData>;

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

export interface StoreOptions {
  lockTimeoutMs?: number;
  /** Called with every record set read from disk (e.g. to register secrets with a redactor). */
  onLoad?: (data: StoreData) => void;
}

const newAgentRef = () => `mcp-${randomBytes(16).toString("base64url")}`;
const LockOwner = z.strictObject({ pid: z.number().int(), host: z.string(), token: z.string() });
const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
};
// fsync on a directory is not supported everywhere; only these mean "unsupported", not "failed".
const FSYNC_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EISDIR", "EPERM", "EBADF"]);

export class SecretsStore {
  readonly dir: string;
  readonly file: string;
  readonly lockFile: string;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly lockTimeoutMs: number;

  constructor(
    home: string,
    /** Normalized provider URL this store is bound to. */
    readonly providerUrl: string,
    private readonly opts: StoreOptions = {},
  ) {
    this.dir = home;
    this.file = join(home, "secrets.json");
    this.lockFile = join(home, "secrets.lock");
    this.lockTimeoutMs = opts.lockTimeoutMs ?? 10_000;
  }

  private checkOwnerAndMode(st: { uid: number; mode: number }, what: string, mode: number) {
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new StoreError("SECRETS_INSECURE", `${what} is owned by another user`);
    }
    if ((st.mode & 0o077) !== 0) throw new StoreError("SECRETS_INSECURE", `${what} must be ${mode.toString(8).padStart(4, "0")}`);
  }

  private async ensureDir() {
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

  private async readUnlocked(): Promise<StoreData | null> {
    let text: string;
    try {
      const st = await lstat(this.file);
      if (!st.isFile()) throw new StoreError("SECRETS_INSECURE", "secrets file is not a regular file");
      this.checkOwnerAndMode(st, "secrets file", 0o600);
      text = await readFile(this.file, "utf8");
    } catch (e) {
      if (e instanceof StoreError) throw e;
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new StoreError("SECRETS_IO", "cannot read secrets file");
    }
    let parsed: any;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new StoreError("SECRETS_CORRUPT", "secrets file is not valid JSON");
    }
    if (parsed && typeof parsed === "object" && parsed.version !== 2) {
      throw new StoreError(
        "SECRETS_UNBOUND",
        "secrets file predates provider binding; it is not migrated automatically (move it aside manually)",
      );
    }
    const r = StoreData.safeParse(parsed);
    if (!r.success) throw new StoreError("SECRETS_CORRUPT", "secrets file has an unexpected shape");
    // Register secrets first: even a mismatched store must never leak its keys.
    this.opts.onLoad?.(r.data);
    if (r.data.providerUrl !== this.providerUrl) {
      throw new StoreError("SECRETS_PROVIDER_MISMATCH", "secrets store is bound to a different provider URL");
    }
    if (r.data.reservations.some((x) => x.providerUrl !== this.providerUrl)) {
      throw new StoreError("SECRETS_PROVIDER_MISMATCH", "a reservation record is bound to a different provider URL");
    }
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
    } catch {
      await rm(tmp, { force: true }).catch(() => {});
      throw new StoreError("SECRETS_IO", "cannot write secrets file");
    }
    // Persist the rename. Unsupported directory fsync is tolerated; any other failure is an error.
    try {
      const dh = await open(this.dir, FS.O_RDONLY);
      try {
        await dh.sync();
      } finally {
        await dh.close();
      }
    } catch (e) {
      if (!FSYNC_UNSUPPORTED.has((e as NodeJS.ErrnoException).code ?? "")) {
        throw new StoreError("SECRETS_IO", "cannot make the secrets write durable (directory fsync failed)");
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
            `secrets lock is held by process ${o.pid}, which is not running; remove ${this.lockFile} manually after making sure no rental MCP is running`,
          );
        }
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
        const data = (await this.readUnlocked()) ?? {
          version: 2 as const,
          providerUrl: this.providerUrl,
          agentRef: newAgentRef(),
          reservations: [],
        };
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

  /** Consistent snapshot (writes are atomic renames). Creates the bound store if absent. */
  async read(): Promise<StoreData> {
    await this.ensureDir();
    const d = await this.readUnlocked();
    if (d) return d;
    return this.update((x) => x);
  }
}
