// Storage port (Task 015 CF-1, design §1.4/§1.5). The provider (`db.ts`, `service.ts`,
// `reconciler.ts`) and the composite store (`composite-provider/src/store.ts`) talk to SQLite only
// through this interface, so a second implementation (Durable Object SQLite, CF-2) can sit
// underneath without changing any SQL text.
//
// This module is runtime-neutral: no `node:*` imports, no module-scope side effects or randomness
// (CF-0 F-1). The Node implementation lives in `sql-port-node.ts`.
//
// Contract every implementation MUST keep (CF-0 report Q2):
// - `run().changes` has SQLite `changes()` semantics: rows changed by THAT statement, excluding
//   index rows. A DO implementation must read it with `SELECT changes()` right after the
//   statement, never from `cursor.rowsWritten` (it counts index rows: 2 for the activation claim,
//   1 for an ignored INSERT OR IGNORE duplicate). Callers test `=== 1`.
// - `transaction(fn)` runs fn atomically: commit on return, roll back on any throw. On Node it is
//   `BEGIN IMMEDIATE ... COMMIT`; on a DO it is `ctx.storage.transactionSync(fn)`. Never span an
//   `await` (settle stays outside the transaction, design §1.6).
// - Constraint errors keep SQLite's message text (`UNIQUE constraint failed: ...`) so
//   `isUniqueViolation()` works unchanged.
// - The schema version lives in the `_schema` table (PRAGMA user_version is not available on DO
//   SQLite). Only the Node implementation additionally mirrors it into PRAGMA user_version.

/** A value read from SQLite. */
export type SqlValue = null | number | bigint | string | Uint8Array;
/** A positional bind parameter. */
export type SqlParam = null | number | bigint | string | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

export interface SqlStatement {
  get(...params: SqlParam[]): SqlRow | undefined;
  all(...params: SqlParam[]): SqlRow[];
  /** `changes` = SQLite `changes()` for this statement (see contract above). */
  run(...params: SqlParam[]): { changes: number };
}

export interface SqlPort {
  /** Run one or more statements without bindings (DDL, fixed DML). */
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  /** Atomic: commit on return, roll back on any throw. Not reentrant. */
  transaction<T>(fn: () => T): T;
  close(): void;
  /**
   * Node only: PRAGMA user_version, the version store used before CF-1. Read once to adopt a DB
   * created by an older build, and kept in sync so an older build reading the file sees the same
   * version. Absent on implementations without PRAGMA user_version (DO SQLite).
   */
  readonly legacyUserVersion?: { read(): number; write(version: number): void };
}

const SCHEMA_TABLE_DDL = "CREATE TABLE IF NOT EXISTS _schema (version INTEGER NOT NULL)";

/**
 * Create the `_schema` table if needed and return the current schema version (0 = new DB).
 * A DB written before CF-1 has no `_schema` row; its PRAGMA user_version (Node only) is adopted
 * into `_schema` in the same transaction.
 */
export function readSchemaVersion(db: SqlPort): number {
  db.exec(SCHEMA_TABLE_DDL);
  return db.transaction(() => {
    const rows = db.prepare("SELECT version FROM _schema").all();
    if (rows.length > 1) throw new Error("_schema must contain at most one row");
    if (rows.length === 1) return Number(rows[0].version);
    const legacy = db.legacyUserVersion?.read() ?? 0;
    if (legacy > 0) db.prepare("INSERT INTO _schema (version) VALUES (?)").run(legacy);
    return legacy;
  });
}

/** Record the schema version. Call inside the migration's transaction. */
export function writeSchemaVersion(db: SqlPort, version: number): void {
  if (!Number.isInteger(version) || version < 0) throw new Error(`invalid schema version ${version}`);
  db.exec(SCHEMA_TABLE_DDL);
  if (db.prepare("UPDATE _schema SET version = ?").run(version).changes === 0)
    db.prepare("INSERT INTO _schema (version) VALUES (?)").run(version);
  db.legacyUserVersion?.write(version);
}

export function isUniqueViolation(e: unknown): boolean {
  return e instanceof Error && /UNIQUE constraint failed/i.test(e.message);
}
