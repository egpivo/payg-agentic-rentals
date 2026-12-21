// SQLite storage (node:sqlite, synchronous). Every multi-row state change runs inside
// `immediate()`, i.e. BEGIN IMMEDIATE ... COMMIT, so it takes the write lock up front and
// either fully commits or fully rolls back. Constraints back the invariants at DB level.
import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

/** Base schema (user_version 1). Exported for migration tests only. */
export const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS rentals (
  rental_id        TEXT PRIMARY KEY,
  resource_id      TEXT NOT NULL,
  exclusive        INTEGER NOT NULL,
  agent_ref        TEXT NOT NULL,
  payer            TEXT NOT NULL,
  duration_sec     INTEGER NOT NULL CHECK (duration_sec > 0),
  amount           TEXT NOT NULL,
  state            TEXT NOT NULL CHECK (state IN ('HELD','SETTLING','UNKNOWN','ACTIVE','ENDED','EXPIRED')),
  hold_until       INTEGER NOT NULL,
  activated_at     INTEGER,
  exclusive_until  INTEGER,
  ended_at         INTEGER,
  end_reason       TEXT,
  renter_key_hash  TEXT NOT NULL UNIQUE,
  idempotency_key  TEXT NOT NULL,
  request_hash     TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  UNIQUE (agent_ref, idempotency_key)
);
-- I1: at most one occupying rental per exclusive resource (time-based ends are applied
-- lazily inside the same write transaction before inserting).
CREATE UNIQUE INDEX IF NOT EXISTS one_occupying_rental
  ON rentals(resource_id) WHERE exclusive = 1 AND state IN ('HELD','SETTLING','UNKNOWN','ACTIVE');

CREATE TABLE IF NOT EXISTS renewals (
  renewal_id       TEXT PRIMARY KEY,
  rental_id        TEXT NOT NULL REFERENCES rentals(rental_id),
  duration_sec     INTEGER NOT NULL CHECK (duration_sec > 0),
  amount           TEXT NOT NULL,
  quote_until      INTEGER NOT NULL,
  state            TEXT NOT NULL CHECK (state IN ('QUOTED','SETTLING','UNKNOWN','APPLIED','EXPIRED','REFUND_DUE')),
  payment_tx_id    TEXT,
  previous_until   INTEGER,
  new_until        INTEGER,
  idempotency_key  TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  UNIQUE (rental_id, idempotency_key)
);
-- at most one unresolved renewal per rental
CREATE UNIQUE INDEX IF NOT EXISTS one_open_renewal
  ON renewals(rental_id) WHERE state IN ('SETTLING','UNKNOWN');

-- Payment attempts and their evidence. Rows are never deleted (audit history).
CREATE TABLE IF NOT EXISTS payment_events (
  payment_id       TEXT PRIMARY KEY,
  tx_id            TEXT NOT NULL UNIQUE,           -- I3: the atomic claim
  rental_id        TEXT NOT NULL REFERENCES rentals(rental_id),
  renewal_id       TEXT REFERENCES renewals(renewal_id),
  kind             TEXT NOT NULL CHECK (kind IN ('activation','renewal')),
  payer            TEXT NOT NULL,
  pay_to           TEXT NOT NULL,
  asa_id           TEXT NOT NULL,
  amount           TEXT NOT NULL,
  network          TEXT NOT NULL,
  first_valid      INTEGER NOT NULL,
  last_valid       INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('settling','unknown','confirmed','failed','refund_due','refunded')),
  settled_at       INTEGER,
  confirmed_round  INTEGER,
  evidence_source  TEXT CHECK (evidence_source IN ('facilitator','chain')),  -- widened by migration v3
  chain_verified_at INTEGER,
  failure_reason   TEXT,
  payment_payload  TEXT NOT NULL DEFAULT '',       -- v1 only; no longer populated (v2)
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
-- only one live (unresolved or confirmed) activation payment per rental
CREATE UNIQUE INDEX IF NOT EXISTS one_live_activation
  ON payment_events(rental_id) WHERE kind = 'activation' AND status IN ('settling','unknown','confirmed');
-- only one live payment per renewal (I8)
CREATE UNIQUE INDEX IF NOT EXISTS one_live_renewal_payment
  ON payment_events(renewal_id) WHERE kind = 'renewal' AND status IN ('settling','unknown','confirmed');

CREATE TABLE IF NOT EXISTS access_tokens (
  token_hash   TEXT PRIMARY KEY,
  rental_id    TEXT NOT NULL UNIQUE REFERENCES rentals(rental_id),  -- one token per rental, never reissued
  resource_id  TEXT NOT NULL,
  issued_at    INTEGER NOT NULL,
  revoked_at   INTEGER
);

CREATE TABLE IF NOT EXISTS releases (
  rental_id    TEXT PRIMARY KEY REFERENCES rentals(rental_id),
  result_json  TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);

-- Application execution trace (operational log). NOT evidence; never shown as proof.
CREATE TABLE IF NOT EXISTS app_trace (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  rental_id   TEXT,
  renewal_id  TEXT,
  tx_id       TEXT,
  event       TEXT NOT NULL,
  detail      TEXT
);
`;

export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(SCHEMA_V1);
  migrate(db);
  return db;
}

/**
 * Forward-only migrations keyed by PRAGMA user_version (v1 = the base SCHEMA above).
 * v2 (Task 004.1): keep the facilitator's settle response for idempotent PAYMENT-RESPONSE
 * replay, record when the facilitator reported success (separate from chain evidence),
 * and stop retaining signed payment payloads (blanked; column kept for compatibility).
 * v3 (Task 011.0): evidence_source may be 'mock' (simulated settlement). SQLite cannot alter a
 * CHECK constraint, so payment_events is rebuilt with the widened CHECK; every row and column is
 * copied unchanged (existing labels are NOT rewritten) and the indexes are recreated.
 */
function migrate(db: Db) {
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (version < 2) {
    immediate(db, () => {
      const cols = new Set((db.prepare("PRAGMA table_info(payment_events)").all() as { name: string }[]).map((c) => c.name));
      if (!cols.has("settle_response")) db.exec("ALTER TABLE payment_events ADD COLUMN settle_response TEXT");
      if (!cols.has("facilitator_settled_at")) db.exec("ALTER TABLE payment_events ADD COLUMN facilitator_settled_at INTEGER");
      db.exec("UPDATE payment_events SET payment_payload = '' WHERE payment_payload <> ''");
      db.exec("PRAGMA user_version = 2");
    });
  }
  if (version < 3) {
    immediate(db, () => {
      db.exec(`CREATE TABLE payment_events_v3 (
  payment_id       TEXT PRIMARY KEY,
  tx_id            TEXT NOT NULL UNIQUE,
  rental_id        TEXT NOT NULL REFERENCES rentals(rental_id),
  renewal_id       TEXT REFERENCES renewals(renewal_id),
  kind             TEXT NOT NULL CHECK (kind IN ('activation','renewal')),
  payer            TEXT NOT NULL,
  pay_to           TEXT NOT NULL,
  asa_id           TEXT NOT NULL,
  amount           TEXT NOT NULL,
  network          TEXT NOT NULL,
  first_valid      INTEGER NOT NULL,
  last_valid       INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('settling','unknown','confirmed','failed','refund_due','refunded')),
  settled_at       INTEGER,
  confirmed_round  INTEGER,
  evidence_source  TEXT CHECK (evidence_source IN ('facilitator','chain','mock')),
  chain_verified_at INTEGER,
  failure_reason   TEXT,
  payment_payload  TEXT NOT NULL DEFAULT '',
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  settle_response  TEXT,
  facilitator_settled_at INTEGER
)`);
      const cols = [
        "payment_id",
        "tx_id",
        "rental_id",
        "renewal_id",
        "kind",
        "payer",
        "pay_to",
        "asa_id",
        "amount",
        "network",
        "first_valid",
        "last_valid",
        "status",
        "settled_at",
        "confirmed_round",
        "evidence_source",
        "chain_verified_at",
        "failure_reason",
        "payment_payload",
        "created_at",
        "updated_at",
        "settle_response",
        "facilitator_settled_at",
      ].join(", ");
      // rowid order is kept: views order payments by (created_at, rowid).
      db.exec(`INSERT INTO payment_events_v3 (rowid, ${cols}) SELECT rowid, ${cols} FROM payment_events ORDER BY rowid`);
      db.exec("DROP TABLE payment_events");
      db.exec("ALTER TABLE payment_events_v3 RENAME TO payment_events");
      db.exec(`CREATE UNIQUE INDEX one_live_activation
  ON payment_events(rental_id) WHERE kind = 'activation' AND status IN ('settling','unknown','confirmed')`);
      db.exec(`CREATE UNIQUE INDEX one_live_renewal_payment
  ON payment_events(renewal_id) WHERE kind = 'renewal' AND status IN ('settling','unknown','confirmed')`);
      db.exec("PRAGMA user_version = 3");
    });
  }
}

/** Run fn inside BEGIN IMMEDIATE; commit on success, roll back on any throw. */
export function immediate<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function isUniqueViolation(e: unknown): boolean {
  return e instanceof Error && /UNIQUE constraint failed/i.test(e.message);
}
