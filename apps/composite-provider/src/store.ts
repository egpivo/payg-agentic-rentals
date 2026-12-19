// Composite Provider persistence (its OWN SQLite file, separate from the customer-facing
// RentalService DB). Holds the durable mapping customer rental ↔ component rentals, the domain
// CompositeRental record (state, observations, obligations) and the append-only event trace.
//
// Every intent is written BEFORE the side effect it describes (component renterKey and
// idempotencyKey before reserve; the signed component payment before it is sent), so a restart
// replays the same request and the component provider deduplicates it.
//
// Secrets at rest (MVP limitation, documented): component renterKeys and access tokens, and the
// MOCK payer key, are stored in this file; protect it like the provider's keystore directory.
import { DatabaseSync } from "node:sqlite";
import { type CompositeRental, TERMINAL_COMPOSITE_STATES } from "@payg/rental-domain";
import { immediate } from "@payg/rental-server";

export type Db = DatabaseSync;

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
-- MOCK settlement only: the never-funded payer key, kept so a restart pays with the same payer.
CREATE TABLE IF NOT EXISTS mock_payer (
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  key_b64  TEXT NOT NULL,
  note     TEXT NOT NULL
);
`;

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
});

export interface Loaded {
  meta: RentalMeta;
  rec: CompositeRental;
  links: Link[];
}

export class CompositeStore {
  readonly db: Db;
  constructor(
    path: string,
    private readonly now: () => number,
  ) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(SCHEMA);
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
    links: Omit<Link, "componentRentalId" | "paymentHeader" | "paymentTxId" | "accessToken">[],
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
           idempotency_key, renter_key) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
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
          l.renterKey,
        );
      this.event(meta.rentalId, "composite.opening", {
        resourceId: meta.resourceId,
        manifestId: meta.manifestId,
        components: links.length,
      });
    });
  }

  get(rentalId: string): Loaded | null {
    const r = this.db.prepare("SELECT * FROM composite_rentals WHERE rental_id = ?").get(rentalId) as Record<string, any> | undefined;
    if (!r) return null;
    const links = (this.db.prepare("SELECT * FROM component_links WHERE rental_id = ? ORDER BY role").all(rentalId) as any[]).map(toLink);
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

  updateLink(
    rentalId: string,
    key: string,
    patch: Partial<Pick<Link, "componentRentalId" | "paymentHeader" | "paymentTxId" | "accessToken">>,
  ) {
    const cols: Record<string, string> = {
      componentRentalId: "component_rental_id",
      paymentHeader: "payment_header",
      paymentTxId: "payment_tx_id",
      accessToken: "access_token",
    };
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return;
    this.db
      .prepare(`UPDATE component_links SET ${entries.map(([k]) => `${cols[k]} = ?`).join(", ")} WHERE rental_id = ? AND key = ?`)
      .run(...entries.map(([, v]) => v as string | null), rentalId, key);
  }

  setPendingToken(rentalId: string, token: string) {
    this.db.prepare("UPDATE composite_rentals SET pending_token = ? WHERE rental_id = ? AND pending_token IS NULL").run(token, rentalId);
  }
  takePendingToken(rentalId: string): string | null {
    return this.tx(() => {
      const r = this.db.prepare("SELECT pending_token FROM composite_rentals WHERE rental_id = ?").get(rentalId) as
        | { pending_token: string | null }
        | undefined;
      if (r?.pending_token) this.db.prepare("UPDATE composite_rentals SET pending_token = NULL WHERE rental_id = ?").run(rentalId);
      return r?.pending_token ?? null;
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

  loadMockPayerKey(generate: () => string): string {
    return this.tx(() => {
      const r = this.db.prepare("SELECT key_b64 FROM mock_payer WHERE id = 1").get() as { key_b64: string } | undefined;
      if (r) return r.key_b64;
      const k = generate();
      this.db.prepare("INSERT INTO mock_payer (id, key_b64, note) VALUES (1, ?, 'MOCK settlement only; never funded')").run(k);
      return k;
    });
  }
}
