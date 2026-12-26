// CF-0 spike shim (outside payments/): build.mjs aliases `node:sqlite` to this module, so the
// UNCHANGED rental-server openDb()/migrate() run against Durable Object SQLite. Every statement
// is recorded (ok / error) so the report shows exactly which PRAGMAs and statements DO SQLite
// refuses. `changes` is reported both ways: cursor.rowsWritten and SELECT changes().
// BEGIN/COMMIT/ROLLBACK are not allowed in DO SQL; this adapter records them and treats them as
// no-ops (a real SqlPort maps immediate() to ctx.storage.transactionSync instead, design §1.4).

interface Cursor {
  toArray(): Record<string, unknown>[];
  one(): Record<string, unknown>;
  rowsWritten: number;
}
interface Storage {
  sql: { exec(q: string, ...b: unknown[]): Cursor };
}

let storage: Storage | null = null;
const stats: { sql: string; ok: boolean; error?: string; rowsWritten?: number; changes?: number }[] = [];
export const setSqlStorage = (s: Storage) => {
  storage = s;
};
export const lastStats = () => stats;
export const resetStats = () => {
  stats.length = 0;
};

const TX = /^\s*(BEGIN|COMMIT|ROLLBACK)\b/i;
// PRAGMAs DO SQLite refuses (SQLITE_AUTH). A real SqlPort drops the Node-only ones and keeps the
// schema version in a table (design §1.5). The spike does the same, and records each mapping.
const NODE_ONLY_PRAGMA = /^\s*PRAGMA\s+(journal_mode|busy_timeout|foreign_keys)\s*=/i;
const UV_READ = /^\s*PRAGMA\s+user_version\s*$/i;
const UV_WRITE = /^\s*PRAGMA\s+user_version\s*=\s*(\d+)\s*$/i;
let mapPragmas = true;
export const setPragmaMapping = (on: boolean) => {
  mapPragmas = on;
};
const short = (q: string) => q.replace(/\s+/g, " ").trim().slice(0, 120);

function exec(q: string, ...b: unknown[]): Cursor | null {
  if (!storage) throw new Error("no DO storage bound");
  if (mapPragmas && NODE_ONLY_PRAGMA.test(q)) {
    stats.push({ sql: short(q), ok: true, error: "mapped: Node-only PRAGMA skipped" });
    return null;
  }
  if (mapPragmas && (UV_READ.test(q) || UV_WRITE.test(q))) {
    storage.sql.exec("CREATE TABLE IF NOT EXISTS _schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)");
    const w = UV_WRITE.exec(q);
    if (w) storage.sql.exec("INSERT INTO _schema (id, version) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET version = excluded.version", Number(w[1]));
    stats.push({ sql: short(q), ok: true, error: "mapped: user_version -> _schema table" });
    return storage.sql.exec("SELECT COALESCE((SELECT version FROM _schema WHERE id = 1), 0) AS user_version");
  }
  if (TX.test(q)) {
    try {
      storage.sql.exec(q);
      stats.push({ sql: short(q), ok: true });
    } catch (e) {
      stats.push({ sql: short(q), ok: false, error: `${(e as Error).message} (treated as no-op by the spike adapter)` });
    }
    return null;
  }
  try {
    const c = storage.sql.exec(q, ...b);
    return c;
  } catch (e) {
    stats.push({ sql: short(q), ok: false, error: (e as Error).message });
    throw e;
  }
}

export class DatabaseSync {
  constructor(_path: string) {}
  exec(q: string) {
    const c = exec(q);
    if (c) {
      c.toArray();
      stats.push({ sql: short(q), ok: true, rowsWritten: c.rowsWritten });
    }
  }
  prepare(q: string) {
    return {
      get: (...b: unknown[]) => {
        const rows = exec(q, ...b)?.toArray() ?? [];
        stats.push({ sql: short(q), ok: true });
        return rows[0];
      },
      all: (...b: unknown[]) => {
        const rows = exec(q, ...b)?.toArray() ?? [];
        stats.push({ sql: short(q), ok: true });
        return rows;
      },
      run: (...b: unknown[]) => {
        const c = exec(q, ...b);
        c?.toArray();
        const changes = Number((storage!.sql.exec("SELECT changes() AS n").one() as { n: number }).n);
        stats.push({ sql: short(q), ok: true, rowsWritten: c?.rowsWritten, changes });
        return { changes, lastInsertRowid: 0 };
      },
    };
  }
  close() {}
}
