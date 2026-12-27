// CF-0 spike shim (outside apps/rental-mcp/src/payments/): a Durable-Object-backed stand-in for
// apps/rental-mcp/src/protected-file.ts, swapped in at bundle time by build.mjs. Same exports, same
// StoreError codes. The read-modify-write closure runs inside ctx.storage.transactionSync, which is
// only possible because the code using it runs INSIDE the Durable Object (design §3.1, B-1).
// Storage handle: workerd may host several DO instances in one isolate, so a module global is
// wrong. payments/journal.ts constructs ProtectedJsonFile(dir, ...) itself, so the shim resolves
// the storage from a registry keyed by `dir`: each RenterDO registers its own unique home dir.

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

interface SpikeStorage {
  sql: { exec(q: string, ...b: unknown[]): { toArray(): Record<string, unknown>[] } };
  transactionSync<R>(fn: () => R): R;
}

const registry = new Map<string, SpikeStorage>();
export const registerStorage = (dir: string, s: SpikeStorage) => registry.set(dir, s);
const storageFor = (dir: string): SpikeStorage => {
  const s = registry.get(dir);
  if (!s) throw new StoreError("SECRETS_IO", "no Durable Object storage registered for this home");
  s.sql.exec("CREATE TABLE IF NOT EXISTS protected_json (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  return s;
};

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
    this.file = `${dir}/${name}.json`;
    this.lockFile = `${this.file}.lock`;
  }
  async ensureDir() {}
  private readSync(): T | null {
    const rows = storageFor(this.dir).sql.exec("SELECT v FROM protected_json WHERE k = ?", this.file).toArray();
    if (rows.length === 0) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(String(rows[0].v));
    } catch {
      throw new StoreError("SECRETS_CORRUPT", `${this.codec.label} is not valid JSON`);
    }
    return this.codec.decode(raw);
  }
  update<R>(fn: (data: T) => R): Promise<R> {
    const run = async () => {
      const s = storageFor(this.dir);
      return s.transactionSync(() => {
        const data = this.readSync() ?? this.codec.create();
        const result = fn(data);
        s.sql.exec(
          "INSERT INTO protected_json (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
          this.file,
          JSON.stringify(this.codec.encode(data)),
        );
        return result;
      });
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }
  async readExisting(): Promise<T | null> {
    return this.readSync();
  }
  async read(): Promise<T> {
    const d = this.readSync();
    if (d) return d;
    return this.update((x) => x);
  }
}
