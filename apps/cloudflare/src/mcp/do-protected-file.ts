// Durable Object implementation of `ProtectedJsonFile` (Task 015 CF-4, design §3.1, §4.2;
// CF-0 report "D-8 recommendation"). In the payg-mcp bundle only, esbuild replaces
// `apps/rental-mcp/src/protected-file.ts` with this module (build.ts), so `secrets-store.ts`,
// `payments/journal.ts` and `payments/policy.ts` run unchanged on RenterDO storage and no file
// under apps/rental-mcp/src/payments/ changes.
//
// - Same exports, same error codes (SECRETS_*), same codec contract.
// - Storage is resolved PER `dir` (the renter's home), never through a module global: several
//   RenterDO instances can share one isolate, and payments/journal.ts constructs
//   `ProtectedJsonFile(dir, ...)` itself. The RenterDO registers its home with `registerDoHome()`.
// - The O_EXCL lock file becomes the existing in-process queue plus `transactionSync` (one writer
//   per DO); the atomic rename becomes one row write inside that transaction. `update(fn)` runs the
//   synchronous closure inside the DO's synchronous transaction: a throw in `fn`, `decode` or
//   `encode` rolls the whole update back.
// - Rows hold JSON text in `payg_protected_files`. Only this module writes them.
// No module-scope randomness (CF-0 F-1).
import type { SqlPort } from "../../../rental-server/src/sql-port.ts";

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

/** Kept for interface parity with the Node module; there is no directory fsync on a DO. */
export const DIR_FSYNC_UNSUPPORTED: ReadonlySet<string> = new Set(["EINVAL"]);
export async function fsyncDirectory(_dir: string): Promise<void> {}

export interface ProtectedFileOptions {
  lockTimeoutMs?: number;
  syncDir?: (dir: string) => Promise<void>;
}

export interface ProtectedFileCodec<T> {
  label: string;
  decode(raw: unknown): T;
  encode(data: T): T;
  create(): T;
}

export const PROTECTED_FILES_DDL =
  "CREATE TABLE IF NOT EXISTS payg_protected_files (name TEXT PRIMARY KEY NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL)";

const homes = new Map<string, SqlPort>();

/** Bind a renter home to its DO storage (idempotent for the same port). */
export function registerDoHome(dir: string, port: SqlPort): void {
  const cur = homes.get(dir);
  if (cur && cur !== port) throw new StoreError("SECRETS_IO", "home is bound to another storage");
  port.exec(PROTECTED_FILES_DDL);
  homes.set(dir, port);
}

/** Forget a home (RenterDO reset / deletion). */
export function unregisterDoHome(dir: string): void {
  homes.delete(dir);
}

const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

export class ProtectedJsonFile<T> {
  readonly file: string;
  readonly lockFile: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly dir: string,
    readonly name: string,
    private readonly codec: ProtectedFileCodec<T>,
    _opts: ProtectedFileOptions = {},
  ) {
    if (!NAME_RE.test(name)) throw new StoreError("SECRETS_IO", "invalid protected file name");
    this.file = `${dir}#${name}`;
    this.lockFile = `${dir}#${name}.lock`;
  }

  private port(): SqlPort {
    const p = homes.get(this.dir);
    if (!p) throw new StoreError("SECRETS_IO", `no storage is bound to the ${this.codec.label}'s home`);
    return p;
  }

  async ensureDir() {
    this.port();
  }

  private readIn(port: SqlPort): T | null {
    const row = port.prepare("SELECT json FROM payg_protected_files WHERE name = ?").get(this.name);
    if (!row) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(row.json));
    } catch {
      throw new StoreError("SECRETS_CORRUPT", `${this.codec.label} is not valid JSON`);
    }
    return this.codec.decode(parsed);
  }

  private writeIn(port: SqlPort, data: T) {
    let text: string;
    try {
      text = JSON.stringify(data);
    } catch {
      throw new StoreError("SECRETS_IO", `cannot write ${this.codec.label}`);
    }
    port
      .prepare(
        "INSERT INTO payg_protected_files (name, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
      )
      .run(this.name, text, Date.now());
  }

  /** Serialized read-modify-write inside one DO transaction. `fn` mutates `data`. */
  update<R>(fn: (data: T) => R): Promise<R> {
    const run = async () => {
      const port = this.port();
      return port.transaction(() => {
        const data = this.readIn(port) ?? this.codec.create();
        const result = fn(data);
        this.writeIn(port, this.codec.encode(data));
        return result;
      });
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  async readExisting(): Promise<T | null> {
    return this.readIn(this.port());
  }

  async read(): Promise<T> {
    const d = this.readIn(this.port());
    if (d) return d;
    return this.update((x) => x);
  }
}
