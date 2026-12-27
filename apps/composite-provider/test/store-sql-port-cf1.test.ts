// Task 015 CF-1: the composite store on the storage port (Node implementation). `_schema` is
// recorded, the additive column migrations stay idempotent, a pre-CF-1 store file is adopted, the
// INSERT OR IGNORE `.changes` check (store.ts addAccounting) holds on the port, and the
// orchestrator's former direct SQL goes through `writeRecord`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";
import { NodeSqlPort, readSchemaVersion } from "@payg/rental-server";
import { COMPOSITE_SCHEMA_VERSION, CompositeStore, initCompositeSchema } from "../src/store.ts";

const dir = mkdtempSync(join(tmpdir(), "payg-cf1-composite-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const key = Buffer.alloc(32, 3);

const insertRental = (db: { exec(sql: string): void }, id: string) =>
  db.exec(`INSERT INTO composite_rentals (rental_id, resource_id, manifest_id, duration_sec, payer, phase, state, record_json, created_at, updated_at)
    VALUES ('${id}','x','m',60,'P','open','ACTIVE','{}',1,1)`);

describe("Task 015 CF-1 composite store on SqlPort", () => {
  test("a new store records _schema = 1 (and the Node user_version mirror); reopening is a no-op", () => {
    const p = join(dir, "new.sqlite");
    new CompositeStore(p, () => 1, { secretsKey: key }).close();
    const s = new CompositeStore(p, () => 1, { secretsKey: key });
    assert.equal(readSchemaVersion(s.db), COMPOSITE_SCHEMA_VERSION);
    assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM _schema").get()!.n, 1);
    s.close();
    const raw = new DatabaseSync(p, { readOnly: true });
    assert.equal((raw.prepare("PRAGMA user_version").get() as any).user_version, COMPOSITE_SCHEMA_VERSION);
    raw.close();
  });

  test("a pre-CF-1 store file (no _schema, missing later columns) is upgraded with its rows kept", () => {
    const p = join(dir, "legacy.sqlite");
    new CompositeStore(p, () => 1, { secretsKey: key }).close();
    const raw = new DatabaseSync(p);
    raw.exec("DROP TABLE _schema; PRAGMA user_version = 0");
    insertRental(raw, "r1");
    raw.exec("ALTER TABLE composite_rentals DROP COLUMN acquire_deadline");
    raw.close();
    const s = new CompositeStore(p, () => 1, { secretsKey: key });
    assert.equal(readSchemaVersion(s.db), COMPOSITE_SCHEMA_VERSION);
    const cols = s.db
      .prepare("PRAGMA table_info(composite_rentals)")
      .all()
      .map((c) => c.name);
    assert.ok(cols.includes("acquire_deadline"));
    assert.equal(s.db.prepare("SELECT rental_id FROM composite_rentals").get()!.rental_id, "r1");
    s.close();
  });

  test("initCompositeSchema works on a bare port; INSERT OR IGNORE changes is 1 then 0 (accounting_entries)", () => {
    const db = new NodeSqlPort(":memory:");
    initCompositeSchema(db);
    initCompositeSchema(db);
    assert.equal(readSchemaVersion(db), COMPOSITE_SCHEMA_VERSION);
    insertRental(db, "r1");
    const add = () =>
      db
        .prepare(
          `INSERT OR IGNORE INTO accounting_entries (rental_id, kind, component_key, role, amount, tx_id, detail, at)
           VALUES ('r1', 'agency_loss', 'k', 'role', '1', NULL, NULL, 1)`,
        )
        .run().changes;
    assert.equal(add(), 1);
    assert.equal(add(), 0);
    db.close();
  });

  test("addAccounting is idempotent through the port; writeRecord updates record and state only, no event", () => {
    const s = new CompositeStore(join(dir, "acct.sqlite"), () => 5, { secretsKey: key });
    insertRental(s.db, "r1");
    const e = { rentalId: "r1", kind: "agency_loss" as const, componentKey: "k", role: "av", amount: "2", txId: null, detail: null };
    assert.equal(s.addAccounting(e), true);
    assert.equal(s.addAccounting({ ...e, amount: "999" }), false);
    assert.deepEqual(
      s.accounting("r1").map((a) => a.amount),
      ["2"],
    );
    const events = s.events("r1").length;
    s.tx(() => s.writeRecord("r1", { rentalId: "r1", state: "RELEASED" } as any, 42));
    const row = s.db.prepare("SELECT record_json, state, updated_at, phase FROM composite_rentals WHERE rental_id = 'r1'").get()!;
    assert.deepEqual(
      { ...row, record_json: JSON.parse(String(row.record_json)) },
      { record_json: { rentalId: "r1", state: "RELEASED" }, state: "RELEASED", updated_at: 42, phase: "open" },
    );
    assert.equal(s.events("r1").length, events);
    s.close();
  });
});
