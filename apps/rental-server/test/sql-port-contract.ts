// Storage port contract (Task 015 CF-1, design §5.1 "Storage port parity"). Runtime-neutral
// invariant checks that every `SqlPort` implementation must pass on the provider schema. CF-1 runs
// them against `NodeSqlPort`; the Durable Object implementation (CF-2) must run the same function.
// The `.changes === 1` cases mirror the call sites CF-0 probed (service.ts activation claim and
// token rotation, store.ts INSERT OR IGNORE), where `rowsWritten` would have been wrong.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { immediate, initProviderSchema, isUniqueViolation } from "../src/db.ts";
import { readSchemaVersion, type SqlPort, writeSchemaVersion } from "../src/sql-port.ts";

export const PROVIDER_SCHEMA_VERSION = 3;

/** Rows as plain objects (node:sqlite returns null-prototype rows). */
export const plain = (rows: object[]) => rows.map((r) => ({ ...r }));

const rental = (db: SqlPort, id: string, opts: { resource?: string; state?: string; exclusive?: 0 | 1 } = {}) =>
  db
    .prepare(
      `INSERT INTO rentals (rental_id, resource_id, exclusive, agent_ref, payer, duration_sec, amount, state, hold_until,
         renter_key_hash, idempotency_key, request_hash, created_at, updated_at)
       VALUES (?, ?, ?, 'agent', 'PAYER', 60, '5', ?, 100, ?, ?, 'rq', 1, 1)`,
    )
    .run(id, opts.resource ?? `res-${id}`, opts.exclusive ?? 1, opts.state ?? "HELD", `rk-${id}`, `idem-${id}`);

const payment = (db: SqlPort, id: string, rentalId: string, opts: { txId?: string; kind?: string; renewalId?: string | null } = {}) =>
  db
    .prepare(
      `INSERT INTO payment_events (payment_id, tx_id, rental_id, renewal_id, kind, payer, pay_to, asa_id, amount, network,
         first_valid, last_valid, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'PAYER', 'PAYTO', '1', '5', 'net', 1, 2, 'settling', 1, 1)`,
    )
    .run(id, opts.txId ?? `tx-${id}`, rentalId, opts.renewalId ?? null, opts.kind ?? "activation");

const count = (db: SqlPort, table: string) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);

const thrown = (fn: () => unknown): Error => {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  assert.fail("expected a throw");
};

/** Register the contract tests for one implementation. `open()` returns a fresh, empty port. */
export function sqlPortContract(name: string, open: () => SqlPort) {
  const withDb = (fn: (db: SqlPort) => void) => () => {
    const db = open();
    try {
      initProviderSchema(db);
      fn(db);
    } finally {
      db.close();
    }
  };

  describe(`SqlPort contract: ${name}`, () => {
    test(
      "migrations v1 to v3 on an empty store record version 3 in _schema (one row); re-init is a no-op",
      withDb((db) => {
        assert.equal(readSchemaVersion(db), PROVIDER_SCHEMA_VERSION);
        assert.deepEqual(plain(db.prepare("SELECT version FROM _schema").all()), [{ version: PROVIDER_SCHEMA_VERSION }]);
        const cols = db
          .prepare("PRAGMA table_info(payment_events)")
          .all()
          .map((c) => c.name);
        for (const c of ["settle_response", "facilitator_settled_at", "evidence_source"]) assert.ok(cols.includes(c), c);
        rental(db, "r1");
        payment(db, "p1", "r1");
        db.exec("UPDATE payment_events SET evidence_source = 'mock'"); // only valid from v3
        initProviderSchema(db);
        assert.equal(readSchemaVersion(db), PROVIDER_SCHEMA_VERSION);
        assert.equal(count(db, "_schema"), 1);
        assert.equal(count(db, "payment_events"), 1, "re-init does not rebuild or drop rows");
      }),
    );

    test(
      "run().changes is 1 for a conditional UPDATE on an indexed table (activation claim) and 0 on no match",
      withDb((db) => {
        rental(db, "r1");
        const claim = () =>
          db.prepare("UPDATE rentals SET state = 'SETTLING', updated_at = ? WHERE rental_id = ? AND state = 'HELD'").run(2, "r1").changes;
        assert.equal(claim(), 1);
        assert.equal(claim(), 0);
      }),
    );

    test(
      "run().changes is 1 for a token rotation UPDATE (PRIMARY KEY + UNIQUE) and 0 on no match",
      withDb((db) => {
        rental(db, "r1");
        db.prepare("INSERT INTO access_tokens (token_hash, rental_id, resource_id, issued_at) VALUES ('h0', 'r1', 'res-r1', 1)").run();
        const rotate = (rentalId: string) =>
          db.prepare("UPDATE access_tokens SET token_hash = ?, issued_at = ?, revoked_at = NULL WHERE rental_id = ?").run("h1", 2, rentalId)
            .changes;
        assert.equal(rotate("r1"), 1);
        assert.equal(rotate("nope"), 0);
      }),
    );

    test(
      "run().changes is 1 for a new INSERT OR IGNORE and 0 for an ignored duplicate",
      withDb((db) => {
        rental(db, "r1");
        const ins = (hash: string) =>
          db
            .prepare("INSERT OR IGNORE INTO access_tokens (token_hash, rental_id, resource_id, issued_at) VALUES (?, 'r1', 'res-r1', 1)")
            .run(hash).changes;
        assert.equal(ins("h0"), 1);
        assert.equal(ins("h0"), 0, "duplicate primary key");
        assert.equal(ins("h-other"), 0, "duplicate UNIQUE rental_id");
        assert.equal(count(db, "access_tokens"), 1);
      }),
    );

    test(
      "transaction commits and returns the value; a throw rolls back every write in it",
      withDb((db) => {
        assert.equal(
          immediate(db, () => {
            rental(db, "r1");
            return "ok";
          }),
          "ok",
        );
        assert.throws(
          () =>
            immediate(db, () => {
              rental(db, "r2");
              db.prepare("UPDATE rentals SET amount = '9' WHERE rental_id = 'r1'").run();
              throw new Error("boom");
            }),
          /boom/,
        );
        assert.equal(count(db, "rentals"), 1);
        assert.equal(db.prepare("SELECT amount FROM rentals WHERE rental_id = 'r1'").get()!.amount, "5");
      }),
    );

    test(
      "I1: a second occupying rental on an exclusive resource is a unique violation; the transaction rolls back",
      withDb((db) => {
        rental(db, "r1", { resource: "venue" });
        const e = thrown(() =>
          immediate(db, () => {
            db.prepare("UPDATE rentals SET amount = '7' WHERE rental_id = 'r1'").run();
            rental(db, "r2", { resource: "venue" });
          }),
        );
        assert.ok(isUniqueViolation(e), e.message);
        assert.equal(db.prepare("SELECT amount FROM rentals WHERE rental_id = 'r1'").get()!.amount, "5");
        // an ended rental no longer occupies the resource
        db.prepare("UPDATE rentals SET state = 'ENDED' WHERE rental_id = 'r1'").run();
        rental(db, "r2", { resource: "venue" });
        // a non-exclusive resource is not guarded by I1
        rental(db, "r3", { resource: "shared", exclusive: 0 });
        rental(db, "r4", { resource: "shared", exclusive: 0 });
      }),
    );

    test(
      "I3: the txid claim (payment_events.tx_id UNIQUE) is a unique violation on reuse",
      withDb((db) => {
        rental(db, "r1");
        rental(db, "r2");
        payment(db, "p1", "r1", { txId: "TX" });
        const e = thrown(() => payment(db, "p2", "r2", { txId: "TX" }));
        assert.ok(isUniqueViolation(e), e.message);
      }),
    );

    test(
      "one live activation per rental and I8 one live payment per renewal are enforced",
      withDb((db) => {
        rental(db, "r1");
        payment(db, "p1", "r1");
        assert.ok(isUniqueViolation(thrown(() => payment(db, "p2", "r1"))));
        db.prepare(
          `INSERT INTO renewals (renewal_id, rental_id, duration_sec, amount, quote_until, state, idempotency_key, created_at, updated_at)
           VALUES ('n1', 'r1', 60, '5', 100, 'SETTLING', 'i', 1, 1)`,
        ).run();
        payment(db, "p3", "r1", { kind: "renewal", renewalId: "n1" });
        assert.ok(isUniqueViolation(thrown(() => payment(db, "p4", "r1", { kind: "renewal", renewalId: "n1" }))));
        db.exec("UPDATE payment_events SET status = 'failed' WHERE payment_id = 'p3'");
        payment(db, "p4", "r1", { kind: "renewal", renewalId: "n1" });
      }),
    );

    test(
      "foreign keys are enforced; CHECK failures are not reported as unique violations",
      withDb((db) => {
        const fk = thrown(() =>
          db
            .prepare(
              `INSERT INTO renewals (renewal_id, rental_id, duration_sec, amount, quote_until, state, idempotency_key, created_at, updated_at)
               VALUES ('n1', 'missing', 60, '5', 100, 'QUOTED', 'i', 1, 1)`,
            )
            .run(),
        );
        assert.match(fk.message, /FOREIGN KEY constraint failed/);
        assert.equal(isUniqueViolation(fk), false);
        const check = thrown(() => rental(db, "r1", { state: "BOGUS" }));
        assert.match(check.message, /CHECK constraint failed/);
        assert.equal(isUniqueViolation(check), false);
      }),
    );

    test(
      "writeSchemaVersion keeps a single _schema row and rejects invalid versions",
      withDb((db) => {
        db.transaction(() => writeSchemaVersion(db, 4));
        db.transaction(() => writeSchemaVersion(db, 5));
        assert.deepEqual(plain(db.prepare("SELECT version FROM _schema").all()), [{ version: 5 }]);
        assert.throws(() => writeSchemaVersion(db, -1), /invalid schema version/);
        assert.throws(() => writeSchemaVersion(db, 1.5), /invalid schema version/);
        db.exec("INSERT INTO _schema (version) VALUES (6)");
        assert.throws(() => readSchemaVersion(db), /at most one row/);
      }),
    );
  });
}
