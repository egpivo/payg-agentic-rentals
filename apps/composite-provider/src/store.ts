// Composite Provider persistence (its OWN SQLite file, separate from the customer-facing
// RentalService DB). Holds the durable mapping customer rental ↔ component rentals, the domain
// CompositeRental record (state, observations, obligations) and the append-only event trace.
//
// Every intent is written BEFORE the side effect it describes (component renterKey and
// idempotencyKey before reserve; the signed component payment before it is sent), so a restart
// replays the same request and the component provider deduplicates it.
//
// Secrets at rest (C3-P2-3): component renterKeys, component access tokens, the withheld customer
// token and the MOCK payer key are sealed with AES-256-GCM (secrets.ts) under a key from a 0600
// key file. The DB file (and -wal/-shm) is created 0600 and refused when group/other-accessible.
//
// Storage goes through the provider's storage port (`SqlPort`, Task 015 CF-1); on Node it is
// `NodeSqlPort` (node:sqlite, same PRAGMAs and BEGIN IMMEDIATE as before).
import { chmodSync, existsSync } from "node:fs";
import { type CompositeRental, TERMINAL_COMPOSITE_STATES } from "@payg/rental-domain";
import { immediate, NodeSqlPort, readSchemaVersion, type SqlPort, writeSchemaVersion } from "@payg/rental-server";
import { assertPrivateFile, createPrivateFile, loadOrCreateKeyFile, SecretBox } from "./secrets.ts";

export type Db = SqlPort;

type BoundCols = "boundRefHash" | "boundManifestId" | "boundMaterialHash" | "boundNestedManifestHash" | "boundQuote";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS composite_rentals (
  rental_id      TEXT PRIMARY KEY,         -- the customer-facing rental id
  resource_id    TEXT NOT NULL,
  manifest_id    TEXT NOT NULL,
  duration_sec   INTEGER NOT NULL CHECK (duration_sec > 0),
  payer          TEXT NOT NULL,            -- customer payer (refund destination)
  phase          TEXT NOT NULL CHECK (phase IN ('opening','open')),
  state          TEXT NOT NULL,
  record_json    TEXT NOT NULL,            -- domain CompositeRental
  pending_token  TEXT,                     -- customer token withheld until backing is verified
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS component_links (
  rental_id            TEXT NOT NULL REFERENCES composite_rentals(rental_id),
  key                  TEXT NOT NULL,      -- componentKey(providerId, resourceId)
  role                 TEXT NOT NULL,
  provider_id          TEXT NOT NULL,
  provider_url         TEXT NOT NULL,
  access_url           TEXT NOT NULL,
  resource_id          TEXT NOT NULL,
  duration_sec         INTEGER NOT NULL,
  amount               TEXT NOT NULL,
  pay_to               TEXT NOT NULL,
  idempotency_key      TEXT NOT NULL,
  renter_key           TEXT NOT NULL,
  component_rental_id  TEXT,
  payment_header       TEXT,
  payment_tx_id        TEXT UNIQUE,        -- one payment per component rental, never re-signed
  access_token         TEXT,
  bound_ref_hash       TEXT,               -- C4-P2-1: hash of the component quote validated at reservation
  bound_manifest_id    TEXT,               -- C4-P2-1: manifestId of a composite component, bound at reservation
  PRIMARY KEY (rental_id, key)
);
CREATE TABLE IF NOT EXISTS composite_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  rental_id  TEXT,
  event      TEXT NOT NULL,
  detail     TEXT
);
-- Last successfully discovered catalogue (manifests are bound by manifestId). Used after a
-- restart while a component provider is down, so obligations can still be resumed.
CREATE TABLE IF NOT EXISTS catalog_snapshot (
  resource_id  TEXT PRIMARY KEY,
  manifest_id  TEXT NOT NULL,
  entry_json   TEXT NOT NULL,
  saved_at     INTEGER NOT NULL
);
-- C3-P2-1: write-ahead customer refund intent, persisted BEFORE submission. A restart resends the
-- SAME intent (same txId); it never prepares a new one unless the old txId was superseded with
-- owner-approved evidence. state: prepared | sent | submit_started (legacy one-step submit whose
-- outcome is unknown: never resubmitted automatically).
CREATE TABLE IF NOT EXISTS refund_intents (
  rental_id   TEXT PRIMARY KEY REFERENCES composite_rentals(rental_id),
  tx_id       TEXT,
  payload     TEXT,
  state       TEXT NOT NULL CHECK (state IN ('prepared','sent','submit_started')),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
-- C3-F2 / M8: accounting entries so the customer refund and the component costs reconcile
-- independently. One row per (rental, kind, component); never updated or deleted.
CREATE TABLE IF NOT EXISTS accounting_entries (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  rental_id      TEXT NOT NULL REFERENCES composite_rentals(rental_id),
  kind           TEXT NOT NULL CHECK (kind IN ('customer_refund_owed','customer_refund_settled','agency_loss')),
  component_key  TEXT NOT NULL DEFAULT '',
  role           TEXT,
  amount         TEXT NOT NULL,
  tx_id          TEXT,
  detail         TEXT,
  at             INTEGER NOT NULL,
  UNIQUE (rental_id, kind, component_key)
);
-- C4-F1: every customer quote this composite issued (manifest hash + price + expiry), so a
-- reservation naming a quoteId can be checked (changed / expired / unknown) without trusting it.
CREATE TABLE IF NOT EXISTS issued_quotes (
  quote_id       TEXT PRIMARY KEY,
  resource_id    TEXT NOT NULL,
  manifest_id    TEXT NOT NULL,
  manifest_hash  TEXT NOT NULL,
  price          TEXT NOT NULL,
  expires_at     INTEGER NOT NULL,
  quote_json     TEXT NOT NULL,
  issued_at      INTEGER NOT NULL
);
-- C4-F1: the reservation commitment (manifest hash + component quote hashes + agreed price +
-- customer authorization). Written once with the reservation; never updated or deleted.
CREATE TABLE IF NOT EXISTS reservation_commitments (
  rental_id         TEXT PRIMARY KEY REFERENCES composite_rentals(rental_id),
  manifest_id       TEXT NOT NULL,
  manifest_hash     TEXT NOT NULL,
  quote_id          TEXT NOT NULL,
  price             TEXT NOT NULL,
  commitment_hash   TEXT NOT NULL,
  commitment_json   TEXT NOT NULL,
  committed_at      INTEGER NOT NULL
);
-- MOCK settlement only: the never-funded payer key, kept so a restart pays with the same payer.
CREATE TABLE IF NOT EXISTS mock_payer (
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  key_b64  TEXT NOT NULL,
  note     TEXT NOT NULL
);
`;

/** Current composite schema version recorded in `_schema` (v1 = SCHEMA plus the column additions below). */
export const COMPOSITE_SCHEMA_VERSION = 1;

/**
 * Create the composite schema and apply the additive column migrations on any storage port.
 * The column checks are idempotent and run on every open, as before CF-1; `PRAGMA table_info` is
 * allowed on DO SQLite (CF-0 Q2). The version is recorded in `_schema`.
 */
export function initCompositeSchema(db: Db): void {
  db.exec(SCHEMA);
  const cols = (db.prepare("PRAGMA table_info(composite_rentals)").all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("acquire_deadline")) db.exec("ALTER TABLE composite_rentals ADD COLUMN acquire_deadline INTEGER");
  const linkCols = (db.prepare("PRAGMA table_info(component_links)").all() as { name: string }[]).map((c) => c.name);
  if (!linkCols.includes("bound_ref_hash")) db.exec("ALTER TABLE component_links ADD COLUMN bound_ref_hash TEXT");
  if (!linkCols.includes("bound_manifest_id")) db.exec("ALTER TABLE component_links ADD COLUMN bound_manifest_id TEXT");
  for (const c of ["bound_material_hash", "bound_nested_manifest_hash", "bound_quote"])
    if (!linkCols.includes(c)) db.exec(`ALTER TABLE component_links ADD COLUMN ${c} TEXT`);
  if (readSchemaVersion(db) < COMPOSITE_SCHEMA_VERSION) db.transaction(() => writeSchemaVersion(db, COMPOSITE_SCHEMA_VERSION));
}

export interface RentalMeta {
  rentalId: string;
  resourceId: string;
  manifestId: string;
  durationSec: number;
  payer: string;
  phase: "opening" | "open";
}

export interface Link {
  rentalId: string;
  key: string;
  role: string;
  providerId: string;
  providerUrl: string;
  accessUrl: string;
  resourceId: string;
  durationSec: number;
  amount: string;
  payTo: string;
  idempotencyKey: string;
  renterKey: string;
  componentRentalId: string | null;
  paymentHeader: string | null;
  paymentTxId: string | null;
  accessToken: string | null;
  /** C4-P2-1: sha256 of the canonical component quote (ComponentRef) validated at reservation. */
  boundRefHash: string | null;
  /** C4-P2-1: manifestId of a composite component, bound at reservation (null for a primitive). */
  boundManifestId: string | null;
  /** C4-F1: hash of the component's MATERIAL identity bound at reservation (null on legacy rows). */
  boundMaterialHash: string | null;
  /** C4-F1: material manifest hash of a composite component (null for a primitive / legacy). */
  boundNestedManifestHash: string | null;
  /** C4-F1: the committed component quote (JSON of ComponentQuoteVersion; null on legacy rows). */
  boundQuote: string | null;
}

const toLink = (r: Record<string, any>): Link => ({
  rentalId: r.rental_id,
  key: r.key,
  role: r.role,
  providerId: r.provider_id,
  providerUrl: r.provider_url,
  accessUrl: r.access_url,
  resourceId: r.resource_id,
  durationSec: r.duration_sec,
  amount: r.amount,
  payTo: r.pay_to,
  idempotencyKey: r.idempotency_key,
  renterKey: r.renter_key,
  componentRentalId: r.component_rental_id,
  paymentHeader: r.payment_header,
  paymentTxId: r.payment_tx_id,
  accessToken: r.access_token,
  boundRefHash: r.bound_ref_hash ?? null,
  boundManifestId: r.bound_manifest_id ?? null,
  boundMaterialHash: r.bound_material_hash ?? null,
  boundNestedManifestHash: r.bound_nested_manifest_hash ?? null,
  boundQuote: r.bound_quote ?? null,
});

export interface RefundIntentRow {
  rentalId: string;
  txId: string | null;
  payload: string | null;
  state: "prepared" | "sent" | "submit_started";
}

export interface AccountingEntry {
  rentalId: string;
  kind: "customer_refund_owed" | "customer_refund_settled" | "agency_loss";
  /** "" for customer-level entries. */
  componentKey: string;
  role: string | null;
  amount: string;
  txId: string | null;
  detail: Record<string, unknown> | null;
}

export interface StoreOptions {
  /** 32-byte secrets key (tests). Otherwise read from / created at `secretsKeyFile`. */
  secretsKey?: Buffer;
  /** Default `<path>.key`. */
  secretsKeyFile?: string;
}

const aad = (col: string, rentalId: string, key = "") => `${col}\u0000${rentalId}\u0000${key}`;

export interface Loaded {
  meta: RentalMeta;
  rec: CompositeRental;
  links: Link[];
}

export class CompositeStore {
  readonly db: Db;
  private readonly box: SecretBox;
  /**
   * `path`: a SQLite file (Node; created 0600, key file next to it unless `secretsKey` is given), or
   * (Task 015 CF-3) an already opened storage port, e.g. the Workers `CompositeDO`'s Durable Object
   * port. A port has no file and no key file, so `secretsKey` is required with it.
   */
  constructor(
    path: string | SqlPort,
    private readonly now: () => number,
    opts: StoreOptions = {},
  ) {
    if (typeof path !== "string") {
      if (!opts.secretsKey) throw new Error("CompositeStore on a storage port requires secretsKey");
      this.box = new SecretBox(opts.secretsKey);
      this.db = path;
      initCompositeSchema(this.db);
      this.sealLegacyPlaintext();
      return;
    }
    const onDisk = path !== ":memory:" && !path.startsWith("file:");
    if (onDisk) {
      for (const f of [path, `${path}-wal`, `${path}-shm`]) assertPrivateFile(f);
      createPrivateFile(path);
    }
    this.box = new SecretBox(opts.secretsKey ?? loadOrCreateKeyFile(opts.secretsKeyFile ?? `${path}.key`));
    this.db = new NodeSqlPort(path);
    initCompositeSchema(this.db);
    if (onDisk) for (const f of [`${path}-wal`, `${path}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
    this.sealLegacyPlaintext();
  }

  private seal(v: string, col: string, rentalId: string, key?: string) {
    return this.box.seal(v, aad(col, rentalId, key));
  }
  private open(v: string | null, col: string, rentalId: string, key?: string): string | null {
    if (v === null || v === undefined) return null;
    return this.box.open(v, aad(col, rentalId, key));
  }

  /** One-time migration: a DB written before C3-P2-3 has plaintext secrets; seal them in place. */
  private sealLegacyPlaintext() {
    this.tx(() => {
      const links = this.db.prepare("SELECT rental_id, key, renter_key, access_token FROM component_links").all() as any[];
      const upd = this.db.prepare("UPDATE component_links SET renter_key = ?, access_token = ? WHERE rental_id = ? AND key = ?");
      for (const l of links) {
        const rk = SecretBox.isSealed(l.renter_key) ? l.renter_key : this.seal(l.renter_key, "renter_key", l.rental_id, l.key);
        const at =
          l.access_token === null || SecretBox.isSealed(l.access_token)
            ? l.access_token
            : this.seal(l.access_token, "access_token", l.rental_id, l.key);
        if (rk !== l.renter_key || at !== l.access_token) upd.run(rk, at, l.rental_id, l.key);
      }
      const pend = this.db.prepare("SELECT rental_id, pending_token FROM composite_rentals WHERE pending_token IS NOT NULL").all() as any[];
      for (const p of pend)
        if (!SecretBox.isSealed(p.pending_token))
          this.db
            .prepare("UPDATE composite_rentals SET pending_token = ? WHERE rental_id = ?")
            .run(this.seal(p.pending_token, "pending_token", p.rental_id), p.rental_id);
      const mk = this.db.prepare("SELECT key_b64 FROM mock_payer WHERE id = 1").get() as { key_b64: string } | undefined;
      if (mk && !SecretBox.isSealed(mk.key_b64))
        this.db.prepare("UPDATE mock_payer SET key_b64 = ? WHERE id = 1").run(this.seal(mk.key_b64, "mock_payer", "1"));
    });
  }

  private toLink(r: Record<string, any>): Link {
    const l = toLink(r);
    return {
      ...l,
      renterKey: this.open(r.renter_key, "renter_key", r.rental_id, r.key)!,
      accessToken: this.open(r.access_token, "access_token", r.rental_id, r.key),
    };
  }

  close() {
    this.db.close();
  }

  tx<T>(fn: () => T): T {
    return immediate(this.db, fn);
  }

  event(rentalId: string | null, event: string, detail?: object) {
    this.db
      .prepare("INSERT INTO composite_events (at, rental_id, event, detail) VALUES (?,?,?,?)")
      .run(this.now(), rentalId, event, detail ? JSON.stringify(detail) : null);
  }

  events(rentalId: string): { event: string; detail: any }[] {
    return (this.db.prepare("SELECT event, detail FROM composite_events WHERE rental_id = ? ORDER BY id").all(rentalId) as any[]).map(
      (r) => ({
        event: r.event,
        detail: r.detail ? JSON.parse(r.detail) : null,
      }),
    );
  }

  insertOpening(
    meta: RentalMeta,
    rec: CompositeRental,
    links: (Omit<Link, "componentRentalId" | "paymentHeader" | "paymentTxId" | "accessToken" | BoundCols> &
      Partial<Pick<Link, BoundCols>>)[],
    commitment?: { manifestId: string; manifestHash: string; quoteId: string; price: string; commitmentHash: string; json: unknown },
  ) {
    this.tx(() => {
      const now = this.now();
      this.db
        .prepare(
          `INSERT INTO composite_rentals (rental_id, resource_id, manifest_id, duration_sec, payer, phase, state, record_json, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          meta.rentalId,
          meta.resourceId,
          meta.manifestId,
          meta.durationSec,
          meta.payer,
          meta.phase,
          rec.state,
          JSON.stringify(rec),
          now,
          now,
        );
      const ins = this.db.prepare(
        `INSERT INTO component_links (rental_id, key, role, provider_id, provider_url, access_url, resource_id, duration_sec, amount, pay_to,
           idempotency_key, renter_key, bound_ref_hash, bound_manifest_id, bound_material_hash, bound_nested_manifest_hash, bound_quote)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      );
      for (const l of links)
        ins.run(
          l.rentalId,
          l.key,
          l.role,
          l.providerId,
          l.providerUrl,
          l.accessUrl,
          l.resourceId,
          l.durationSec,
          l.amount,
          l.payTo,
          l.idempotencyKey,
          this.seal(l.renterKey, "renter_key", l.rentalId, l.key),
          l.boundRefHash ?? null,
          l.boundManifestId ?? null,
          l.boundMaterialHash ?? null,
          l.boundNestedManifestHash ?? null,
          l.boundQuote ?? null,
        );
      this.event(meta.rentalId, "composite.opening", {
        resourceId: meta.resourceId,
        manifestId: meta.manifestId,
        components: links.length,
      });
      if (commitment) {
        this.db
          .prepare(
            `INSERT INTO reservation_commitments (rental_id, manifest_id, manifest_hash, quote_id, price, commitment_hash, commitment_json, committed_at)
             VALUES (?,?,?,?,?,?,?,?)`,
          )
          .run(
            meta.rentalId,
            commitment.manifestId,
            commitment.manifestHash,
            commitment.quoteId,
            commitment.price,
            commitment.commitmentHash,
            JSON.stringify(commitment.json),
            now,
          );
        // The journal keeps every hash the reservation is bound to (C4-F1).
        this.event(meta.rentalId, "reservation.committed", commitment.json as object);
      }
    });
  }

  get(rentalId: string): Loaded | null {
    const r = this.db.prepare("SELECT * FROM composite_rentals WHERE rental_id = ?").get(rentalId) as Record<string, any> | undefined;
    if (!r) return null;
    const links = (this.db.prepare("SELECT * FROM component_links WHERE rental_id = ? ORDER BY role").all(rentalId) as any[]).map((x) =>
      this.toLink(x),
    );
    return {
      meta: {
        rentalId: r.rental_id,
        resourceId: r.resource_id,
        manifestId: r.manifest_id,
        durationSec: r.duration_sec,
        payer: r.payer,
        phase: r.phase,
      },
      rec: JSON.parse(r.record_json) as CompositeRental,
      links,
    };
  }

  /** Persist a new domain record (and optionally the phase). */
  save(rec: CompositeRental, event?: string, detail?: object, phase?: "open") {
    this.tx(() => {
      this.db
        .prepare(
          `UPDATE composite_rentals SET state = ?, record_json = ?, updated_at = ?${phase ? ", phase = 'open'" : ""} WHERE rental_id = ?`,
        )
        .run(rec.state, JSON.stringify(rec), this.now(), rec.rentalId);
      if (event) this.event(rec.rentalId, event, { state: rec.state, ...detail });
    });
  }

  /** Persist the domain record and state with an explicit timestamp, no event (call inside `tx`). */
  writeRecord(rentalId: string, rec: CompositeRental, updatedAt: number) {
    this.db
      .prepare("UPDATE composite_rentals SET record_json = ?, state = ?, updated_at = ? WHERE rental_id = ?")
      .run(JSON.stringify(rec), rec.state, updatedAt, rentalId);
  }

  updateLink(
    rentalId: string,
    key: string,
    patch: Partial<Pick<Link, "componentRentalId" | "paymentHeader" | "paymentTxId" | "accessToken" | BoundCols>>,
  ) {
    const cols: Record<string, string> = {
      componentRentalId: "component_rental_id",
      paymentHeader: "payment_header",
      paymentTxId: "payment_tx_id",
      accessToken: "access_token",
      boundRefHash: "bound_ref_hash",
      boundManifestId: "bound_manifest_id",
      boundMaterialHash: "bound_material_hash",
      boundNestedManifestHash: "bound_nested_manifest_hash",
      boundQuote: "bound_quote",
    };
    const entries = Object.entries(patch)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, k === "accessToken" && v !== null ? this.seal(v as string, "access_token", rentalId, key) : v] as const);
    if (entries.length === 0) return;
    this.db
      .prepare(`UPDATE component_links SET ${entries.map(([k]) => `${cols[k]} = ?`).join(", ")} WHERE rental_id = ? AND key = ?`)
      .run(...entries.map(([, v]) => v as string | null), rentalId, key);
  }

  setPendingToken(rentalId: string, token: string) {
    this.db
      .prepare("UPDATE composite_rentals SET pending_token = ? WHERE rental_id = ? AND pending_token IS NULL")
      .run(this.seal(token, "pending_token", rentalId), rentalId);
  }
  takePendingToken(rentalId: string): string | null {
    return this.tx(() => {
      const r = this.db.prepare("SELECT pending_token FROM composite_rentals WHERE rental_id = ?").get(rentalId) as
        | { pending_token: string | null }
        | undefined;
      if (r?.pending_token) this.db.prepare("UPDATE composite_rentals SET pending_token = NULL WHERE rental_id = ?").run(rentalId);
      return r?.pending_token ? this.open(r.pending_token, "pending_token", rentalId) : null;
    });
  }
  dropPendingToken(rentalId: string) {
    this.db.prepare("UPDATE composite_rentals SET pending_token = NULL WHERE rental_id = ?").run(rentalId);
  }

  /** Rentals that still need work: not terminal, still opening, or with an unresolved obligation. */
  unfinished(): string[] {
    const rows = this.db.prepare("SELECT rental_id, phase, state, record_json FROM composite_rentals ORDER BY created_at").all() as any[];
    return rows
      .filter((r) => {
        if (r.phase === "opening") return true;
        if (!TERMINAL_COMPOSITE_STATES.includes(r.state)) return true;
        const rec = JSON.parse(r.record_json) as CompositeRental;
        return rec.obligations.some((o) => o.state !== "done");
      })
      .map((r) => r.rental_id);
  }

  saveCatalog(entries: { resourceId: string; manifestId: string; entry: unknown }[]) {
    this.tx(() => {
      const st = this.db.prepare(
        "INSERT INTO catalog_snapshot (resource_id, manifest_id, entry_json, saved_at) VALUES (?,?,?,?) " +
          "ON CONFLICT(resource_id) DO UPDATE SET manifest_id = excluded.manifest_id, entry_json = excluded.entry_json, saved_at = excluded.saved_at",
      );
      for (const e of entries) st.run(e.resourceId, e.manifestId, JSON.stringify(e.entry), this.now());
    });
  }

  loadCatalog(): Map<string, unknown> {
    const rows = this.db.prepare("SELECT resource_id, entry_json FROM catalog_snapshot").all() as {
      resource_id: string;
      entry_json: string;
    }[];
    return new Map(rows.map((r) => [r.resource_id, JSON.parse(r.entry_json)]));
  }

  /** C4-F1: record a customer quote as issued (idempotent per quoteId). */
  recordQuote(q: { quoteId: string; resourceId: string; manifestId: string; manifestHash: string; price: string; expiresAt: number }) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO issued_quotes (quote_id, resource_id, manifest_id, manifest_hash, price, expires_at, quote_json, issued_at)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(q.quoteId, q.resourceId, q.manifestId, q.manifestHash, q.price, q.expiresAt, JSON.stringify(q), this.now());
  }

  issuedQuote(quoteId: string): { quoteId: string; resourceId: string; manifestHash: string; price: string; expiresAt: number } | null {
    const r = this.db.prepare("SELECT * FROM issued_quotes WHERE quote_id = ?").get(quoteId) as Record<string, any> | undefined;
    return r
      ? { quoteId: r.quote_id, resourceId: r.resource_id, manifestHash: r.manifest_hash, price: r.price, expiresAt: r.expires_at }
      : null;
  }

  /** C4-F1: the reservation commitment (null for reservations made before C4-F1). */
  commitment(rentalId: string): { manifestHash: string; quoteId: string; price: string; commitmentHash: string; json: any } | null {
    const r = this.db.prepare("SELECT * FROM reservation_commitments WHERE rental_id = ?").get(rentalId) as Record<string, any> | undefined;
    return r
      ? {
          manifestHash: r.manifest_hash,
          quoteId: r.quote_id,
          price: r.price,
          commitmentHash: r.commitment_hash,
          json: JSON.parse(r.commitment_json),
        }
      : null;
  }

  loadMockPayerKey(generate: () => string): string {
    return this.tx(() => {
      const r = this.db.prepare("SELECT key_b64 FROM mock_payer WHERE id = 1").get() as { key_b64: string } | undefined;
      if (r) return this.open(r.key_b64, "mock_payer", "1")!;
      const k = generate();
      this.db
        .prepare("INSERT INTO mock_payer (id, key_b64, note) VALUES (1, ?, 'MOCK settlement only; never funded')")
        .run(this.seal(k, "mock_payer", "1"));
      return k;
    });
  }

  // ------------------------------------------------------------------ acquisition deadline (C3-P2-2)
  /** Record the ACQUIRING deadline once; an existing (persisted) deadline is kept across restarts. */
  ensureAcquireDeadline(rentalId: string, at: number): number {
    return this.tx(() => {
      this.db
        .prepare("UPDATE composite_rentals SET acquire_deadline = ? WHERE rental_id = ? AND acquire_deadline IS NULL")
        .run(at, rentalId);
      return this.acquireDeadline(rentalId)!;
    });
  }
  acquireDeadline(rentalId: string): number | null {
    const r = this.db.prepare("SELECT acquire_deadline FROM composite_rentals WHERE rental_id = ?").get(rentalId) as
      | { acquire_deadline: number | null }
      | undefined;
    return r?.acquire_deadline ?? null;
  }

  // ------------------------------------------------------------------ refund intents (C3-P2-1)
  refundIntent(rentalId: string): RefundIntentRow | null {
    const r = this.db.prepare("SELECT * FROM refund_intents WHERE rental_id = ?").get(rentalId) as Record<string, any> | undefined;
    return r ? { rentalId: r.rental_id, txId: r.tx_id, payload: r.payload, state: r.state } : null;
  }
  /** Write-ahead: insert (or replace a superseded) intent. */
  putRefundIntent(i: RefundIntentRow, detail: object = {}) {
    this.tx(() => {
      this.db
        .prepare(
          `INSERT INTO refund_intents (rental_id, tx_id, payload, state, created_at, updated_at) VALUES (?,?,?,?,?,?)
           ON CONFLICT(rental_id) DO UPDATE SET tx_id = excluded.tx_id, payload = excluded.payload, state = excluded.state, updated_at = excluded.updated_at`,
        )
        .run(i.rentalId, i.txId, i.payload, i.state, this.now(), this.now());
      this.event(i.rentalId, "refund.intent", { txId: i.txId, state: i.state, ...detail });
    });
  }
  markRefundIntent(rentalId: string, patch: { txId?: string; state: RefundIntentRow["state"] }) {
    this.db
      .prepare("UPDATE refund_intents SET tx_id = COALESCE(?, tx_id), state = ?, updated_at = ? WHERE rental_id = ?")
      .run(patch.txId ?? null, patch.state, this.now(), rentalId);
  }
  dropRefundIntent(rentalId: string) {
    this.db.prepare("DELETE FROM refund_intents WHERE rental_id = ?").run(rentalId);
  }

  // ------------------------------------------------------------------ accounting (C3-F2 / M8)
  /** Idempotent: an existing (rental, kind, component) entry is never changed. True if inserted. */
  addAccounting(e: AccountingEntry): boolean {
    return this.tx(() => {
      const n = this.db
        .prepare(
          `INSERT OR IGNORE INTO accounting_entries (rental_id, kind, component_key, role, amount, tx_id, detail, at)
           VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(e.rentalId, e.kind, e.componentKey, e.role, e.amount, e.txId, e.detail ? JSON.stringify(e.detail) : null, this.now()).changes;
      if (n === 1) this.event(e.rentalId, `accounting.${e.kind}`, { role: e.role, amount: e.amount, txId: e.txId, ...(e.detail ?? {}) });
      return n === 1;
    });
  }
  accounting(rentalId: string): AccountingEntry[] {
    return (this.db.prepare("SELECT * FROM accounting_entries WHERE rental_id = ? ORDER BY id").all(rentalId) as any[]).map((r) => ({
      rentalId: r.rental_id,
      kind: r.kind,
      componentKey: r.component_key,
      role: r.role,
      amount: r.amount,
      txId: r.tx_id,
      detail: r.detail ? JSON.parse(r.detail) : null,
    }));
  }
}
