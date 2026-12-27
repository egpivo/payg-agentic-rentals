// Durable Object implementation of the storage port (Task 015 CF-2, design §1.4/§1.5). It keeps
// the contract of `rental-server/src/sql-port.ts` as CF-0 measured it (spikes/cf0/REPORT.md Q2):
// - `run().changes` comes from `SELECT changes()` executed right after the statement, inside the
//   same synchronous call. Never `cursor.rowsWritten`: it counts index rows (2 for the activation
//   claim, 1 for an ignored INSERT OR IGNORE duplicate) and would break every `=== 1` check.
// - `transaction(fn)` is `ctx.storage.transactionSync(fn)` (DO SQL refuses BEGIN/COMMIT).
// - No PRAGMA journal_mode/busy_timeout/foreign_keys (SQLITE_AUTH on DO SQLite; foreign keys are
//   enforced there by default). The schema version lives in `_schema`; there is no
//   `legacyUserVersion` because DO SQLite has no PRAGMA user_version.
// - Constraint errors keep SQLite's text (`UNIQUE constraint failed: ...`), so
//   `isUniqueViolation()` works unchanged.
import type { DurableObjectStorage } from "cloudflare:workers";
import type { SqlParam, SqlPort, SqlRow, SqlStatement } from "../../rental-server/src/sql-port.ts";

export class DoSqlPort implements SqlPort {
  constructor(private readonly storage: DurableObjectStorage) {}

  exec(sql: string): void {
    this.storage.sql.exec(sql).toArray();
  }

  prepare(sql: string): SqlStatement {
    const sqlStorage = this.storage.sql;
    return {
      get: (...params: SqlParam[]) => sqlStorage.exec<SqlRow>(sql, ...params).toArray()[0],
      all: (...params: SqlParam[]) => sqlStorage.exec<SqlRow>(sql, ...params).toArray(),
      run: (...params: SqlParam[]) => {
        sqlStorage.exec(sql, ...params).toArray();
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
