// Node implementation of the storage port (Task 015 CF-1): `node:sqlite` DatabaseSync, exactly the
// settings the provider and composite stores used before the port existed (WAL, busy_timeout,
// foreign keys, BEGIN IMMEDIATE). Behaviour is unchanged; only the handle type is new.
import { DatabaseSync } from "node:sqlite";
import type { SqlParam, SqlPort, SqlRow, SqlStatement } from "./sql-port.ts";

export class NodeSqlPort implements SqlPort {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA foreign_keys = ON");
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  prepare(sql: string): SqlStatement {
    const st = this.db.prepare(sql);
    return {
      get: (...params: SqlParam[]) => st.get(...params) as SqlRow | undefined,
      all: (...params: SqlParam[]) => st.all(...params) as SqlRow[],
      run: (...params: SqlParam[]) => ({ changes: Number(st.run(...params).changes) }),
    };
  }

  /** BEGIN IMMEDIATE: take the write lock up front; commit on success, roll back on any throw. */
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  close(): void {
    this.db.close();
  }

  readonly legacyUserVersion = {
    read: (): number => Number((this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version),
    write: (version: number): void => {
      if (!Number.isInteger(version) || version < 0) throw new Error(`invalid schema version ${version}`);
      this.db.exec(`PRAGMA user_version = ${version}`);
    },
  };
}
