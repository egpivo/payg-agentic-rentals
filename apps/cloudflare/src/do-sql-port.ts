// Durable Object implementation of the storage port (Task 015 CF-2, design §1.4/§1.5). It keeps
// the contract of `rental-server/src/sql-port.ts` as CF-0 measured it (spikes/cf0/REPORT.md Q2):
// - `run().changes` comes from `SELECT changes()` executed right after the statement, inside the
//   same synchronous call. Never `cursor.rowsWritten`: it counts index rows (2 for the activation
//   claim, 1 for an ignored INSERT OR IGNORE duplicate) and would break every `=== 1` check.
// - `transaction(fn)` is `ctx.storage.transactionSync(fn)` (DO SQL refuses BEGIN/COMMIT). Nested
//   calls nest as savepoints (an inner throw rolls back only the inner part), measured in workerd.
// - No PRAGMA journal_mode/busy_timeout/foreign_keys (SQLITE_AUTH on DO SQLite; foreign keys are
//   enforced there by default). The schema version lives in `_schema`; there is no
//   `legacyUserVersion` because DO SQLite has no PRAGMA user_version.
// - Constraint errors keep SQLite's text (`UNIQUE constraint failed: ...`), so
//   `isUniqueViolation()` works unchanged.
//
// CF-3: a `CompositeDO` holds two stores in its one SQLite database, the customer-facing provider
// schema and the orchestration store. Their table names are disjoint except the version table
// `_schema` that both use. `schemaTable` gives one of the two ports its own version table: the
// identifier `_schema` (whole word only) is rewritten to that name in every statement of this port.
import type { DurableObjectStorage } from "cloudflare:workers";
import type { SqlParam, SqlPort, SqlRow, SqlStatement } from "../../rental-server/src/sql-port.ts";

export interface DoSqlPortOptions {
  /** Version table of this port instead of `_schema` (CF-3: two stores in one DO). */
  schemaTable?: string;
}

const SCHEMA_IDENT = /\b_schema\b/g;

export class DoSqlPort implements SqlPort {
  private readonly rewrite: (sql: string) => string;

  constructor(
    private readonly storage: DurableObjectStorage,
    opts: DoSqlPortOptions = {},
  ) {
    const table = opts.schemaTable;
    if (table !== undefined && !/^_schema_[a-z]{1,32}$/.test(table)) throw new Error("DoSqlPort: invalid schemaTable");
    this.rewrite = table === undefined ? (sql) => sql : (sql) => sql.replace(SCHEMA_IDENT, table);
  }

  exec(sql: string): void {
    this.storage.sql.exec(this.rewrite(sql)).toArray();
  }

  prepare(sql: string): SqlStatement {
    const sqlStorage = this.storage.sql;
    const text = this.rewrite(sql);
    return {
      get: (...params: SqlParam[]) => sqlStorage.exec<SqlRow>(text, ...params).toArray()[0],
      all: (...params: SqlParam[]) => sqlStorage.exec<SqlRow>(text, ...params).toArray(),
      run: (...params: SqlParam[]) => {
        sqlStorage.exec(text, ...params).toArray();
        const row = sqlStorage.exec<{ n: number }>("SELECT changes() AS n").one();
        return { changes: Number(row.n) };
      },
    };
  }

  /** Atomic: commit on return, roll back on any throw (the DO's synchronous transaction API). */
  transaction<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  /** The DO owns its storage; there is no handle to close. */
  close(): void {}
}
