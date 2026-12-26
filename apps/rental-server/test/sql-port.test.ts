// Task 015 CF-1: storage port, Node implementation. The shared contract (sql-port-contract.ts)
// runs against NodeSqlPort; the Node-only cases cover adopting DBs written before CF-1 (schema
// version in PRAGMA user_version, no `_schema` table) and the user_version mirror.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { openDb, SCHEMA_V1 } from "../src/db.ts";
import { readSchemaVersion } from "../src/sql-port.ts";
import { NodeSqlPort } from "../src/sql-port-node.ts";
import { privateTempDir } from "./helpers.ts";
import { PROVIDER_SCHEMA_VERSION, plain, sqlPortContract } from "./sql-port-contract.ts";

sqlPortContract("NodeSqlPort (:memory:)", () => new NodeSqlPort(":memory:"));
sqlPortContract("NodeSqlPort (file)", () => new NodeSqlPort(join(privateTempDir("payg-cf1-port-"), "p.sqlite")));

const userVersion = (db: DatabaseSync) => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
const hasSchemaTable = (db: DatabaseSync) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_schema'").get();

/** A provider DB exactly as a pre-CF-1 build left it at v3: user_version 3, no `_schema`. */
function legacyV3(path: string) {
  const old = new DatabaseSync(path);
  old.exec(SCHEMA_V1);
  old.exec("ALTER TABLE payment_events ADD COLUMN settle_response TEXT");
  old.exec("ALTER TABLE payment_events ADD COLUMN facilitator_settled_at INTEGER");
  old.exec("PRAGMA user_version = 2");
  old.close();
  openDb(path).close(); // v2 -> v3 through the port
  const db = new DatabaseSync(path);
  db.exec("DROP TABLE _schema"); // back to the pre-CF-1 layout
  assert.equal(userVersion(db), 3);
  db.prepare("INSERT INTO rentals VALUES ('r1','res',1,'a','P',60,'5','ACTIVE',10,11,71,NULL,NULL,'h1','i1','q1',1,1)").run();
  db.exec(
    "INSERT INTO payment_events (rowid, payment_id, tx_id, rental_id, kind, payer, pay_to, asa_id, amount, network, first_valid, last_valid, status, evidence_source, created_at, updated_at) VALUES (7, 'p1', 'tx-p1', 'r1', 'activation', 'P', 'T', '1', '5', 'n', 1, 2, 'confirmed', 'mock', 1, 1)",
  );
  db.close();
}

describe("Task 015 CF-1 storage port (Node)", () => {
  test("NodeSqlPort keeps the pre-CF-1 connection settings: WAL, busy_timeout, foreign keys", () => {
    const db = new NodeSqlPort(join(privateTempDir("payg-cf1-pragma-"), "p.sqlite"));
    assert.equal(db.prepare("PRAGMA journal_mode").get()!.journal_mode, "wal");
    assert.equal(Number(db.prepare("PRAGMA busy_timeout").get()!.timeout), 5000);
    assert.equal(Number(db.prepare("PRAGMA foreign_keys").get()!.foreign_keys), 1);
    db.close();
  });

  test("NodeSqlPort transaction is BEGIN IMMEDIATE and not reentrant", () => {
    const db = new NodeSqlPort(":memory:");
    assert.throws(() => db.transaction(() => db.transaction(() => 1)), /within a transaction/);
    // the outer transaction was rolled back and the connection is usable
    assert.equal(
      db.transaction(() => 2),
      2,
    );
    db.close();
  });

  test("a fresh file gets _schema = 3 and the user_version mirror = 3", () => {
    const path = join(privateTempDir("payg-cf1-new-"), "p.sqlite");
    openDb(path).close();
    const raw = new DatabaseSync(path, { readOnly: true });
    assert.deepEqual(plain(raw.prepare("SELECT version FROM _schema").all()), [{ version: PROVIDER_SCHEMA_VERSION }]);
    assert.equal(userVersion(raw), PROVIDER_SCHEMA_VERSION);
    raw.close();
  });

  test("a pre-CF-1 v3 DB (user_version only) is adopted without re-running migrations", () => {
    const path = join(privateTempDir("payg-cf1-legacy3-"), "p.sqlite");
    legacyV3(path);
    const before = new DatabaseSync(path, { readOnly: true });
    const schemaBefore = before.prepare("SELECT type, name, sql FROM sqlite_master WHERE name <> '_schema' ORDER BY name").all();
    before.close();

    const db = openDb(path);
    assert.equal(readSchemaVersion(db), PROVIDER_SCHEMA_VERSION);
    assert.deepEqual(
      plain(db.prepare("SELECT rowid, payment_id, evidence_source FROM payment_events").all()),
      [{ rowid: 7, payment_id: "p1", evidence_source: "mock" }],
      "row, rowid and v3-only label kept",
    );
    db.close();

    const raw = new DatabaseSync(path, { readOnly: true });
    assert.ok(hasSchemaTable(raw));
    assert.deepEqual(plain(raw.prepare("SELECT version FROM _schema").all()), [{ version: PROVIDER_SCHEMA_VERSION }]);
    assert.deepEqual(
      raw.prepare("SELECT type, name, sql FROM sqlite_master WHERE name <> '_schema' ORDER BY name").all(),
      schemaBefore,
      "no table or index was rebuilt",
    );
    raw.close();
  });

  test("a pre-CF-1 v1 DB (user_version 0, rows present) migrates to v3 and records _schema", () => {
    const path = join(privateTempDir("payg-cf1-legacy1-"), "p.sqlite");
    const old = new DatabaseSync(path);
    old.exec(SCHEMA_V1);
    old.prepare("INSERT INTO rentals VALUES ('r1','res',1,'a','P',60,'5','ACTIVE',10,11,71,NULL,NULL,'h1','i1','q1',1,1)").run();
    old.exec(
      "INSERT INTO payment_events (payment_id, tx_id, rental_id, kind, payer, pay_to, asa_id, amount, network, first_valid, last_valid, status, evidence_source, payment_payload, created_at, updated_at) VALUES ('p1', 'tx-p1', 'r1', 'activation', 'P', 'T', '1', '5', 'n', 1, 2, 'confirmed', 'chain', 'SIGNED-PAYLOAD', 1, 1)",
    );
    old.close();
    const db = openDb(path);
    assert.equal(readSchemaVersion(db), PROVIDER_SCHEMA_VERSION);
    const row = db.prepare("SELECT payment_payload, evidence_source FROM payment_events").get()!;
    assert.equal(row.payment_payload, "", "v2 blanks retained payloads");
    assert.equal(row.evidence_source, "chain", "v3 does not rewrite labels");
    db.close();
  });

  test("the _schema row takes precedence over a stale user_version (no re-migration)", () => {
    const path = join(privateTempDir("payg-cf1-precedence-"), "p.sqlite");
    openDb(path).close();
    const raw = new DatabaseSync(path);
    raw.exec("PRAGMA user_version = 0");
    raw.close();
    const db = openDb(path);
    assert.equal(readSchemaVersion(db), PROVIDER_SCHEMA_VERSION);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM _schema").get()!.n, 1);
    db.close();
    const after = new DatabaseSync(path, { readOnly: true });
    assert.equal(userVersion(after), 0, "no migration ran (a migration would have rewritten the mirror)");
    after.close();
  });
});
