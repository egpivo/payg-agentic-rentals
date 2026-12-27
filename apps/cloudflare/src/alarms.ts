// Multiplexed Durable Object alarm (Task 015 CF-3, design §1.6, D-11(a), D-13(a)). A DO has one
// alarm slot; it carries two deadlines:
// - the reconciler deadline, set only while the DO has pending work, at RECONCILE_INTERVAL_MS
//   (default 5 s). A DO without pending work never re-arms the reconciler (no idle cost);
// - the idle deadline, last_activity_at + IDLE_TTL_MS (default 7 days, D-13(a)). Every request
//   records last_activity_at.
// The alarm is always min(reconcileDeadline, idleDeadline). DOs cannot be listed, so "deleting an
// idle tenant" means each DO, when its idle deadline fires with no pending work, deletes its own
// storage (`deleteAll()`). A DO with pending work is never deleted; it keeps reconciling.
//
// Requests only ever move the alarm earlier (so steady traffic cannot postpone reconciliation
// forever); an alarm that fires before a deadline is due just re-arms. No module-scope state or
// randomness (CF-0 F-1).
import type { DurableObjectStorage } from "cloudflare:workers";
import type { SqlPort } from "../../rental-server/src/sql-port.ts";

export const DEFAULT_RECONCILE_INTERVAL_MS = 5_000;
export const DEFAULT_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_MS = 365 * 24 * 60 * 60 * 1000;

export interface AlarmConfig {
  reconcileMs: number;
  idleTtlMs: number;
}

export class AlarmConfigError extends Error {
  readonly code = "CONFIG_INVALID";
}

function intVar(env: Record<string, unknown>, name: string, dflt: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return dflt;
  const n = typeof raw === "number" ? raw : /^[0-9]{1,13}$/.test(String(raw)) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(n) || n < min || n > MAX_MS)
    throw new AlarmConfigError(`${name} must be an integer number of milliseconds >= ${min}`);
  return n;
}

/** Alarm timing from plain (non-secret) Worker vars. Refuses malformed values (fail closed). */
export function alarmConfig(env: Record<string, unknown>): AlarmConfig {
  return {
    reconcileMs: intVar(env, "RECONCILE_INTERVAL_MS", DEFAULT_RECONCILE_INTERVAL_MS, 100),
    idleTtlMs: intVar(env, "IDLE_TTL_MS", DEFAULT_IDLE_TTL_MS, 1_000),
  };
}

const ACTIVITY_DDL =
  "CREATE TABLE IF NOT EXISTS payg_do_activity (id INTEGER PRIMARY KEY CHECK (id = 1), last_activity_at INTEGER NOT NULL)";

export interface AlarmState {
  alarmAt: number | null;
  lastActivityAt: number | null;
  idleDeadline: number | null;
}

export class AlarmScheduler {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly db: SqlPort,
    private readonly cfg: AlarmConfig,
    private readonly now: () => number = Date.now,
  ) {}

  /** Idempotent; part of every DO's local schema. */
  init(): void {
    this.db.exec(ACTIVITY_DDL);
  }

  /** Record a request (design §1.6: every DO records last_activity_at on each request). */
  touch(): void {
    this.db
      .prepare(
        "INSERT INTO payg_do_activity (id, last_activity_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_activity_at = excluded.last_activity_at",
      )
      .run(this.now());
  }

  lastActivityAt(): number | null {
    const r = this.db.prepare("SELECT last_activity_at FROM payg_do_activity WHERE id = 1").get();
    return r ? Number(r.last_activity_at) : null;
  }

  private idleDeadline(): number {
    return (this.lastActivityAt() ?? this.now()) + this.cfg.idleTtlMs;
  }

  /** The idle deadline has passed. */
  idleDue(): boolean {
    return this.now() >= this.idleDeadline();
  }

  /**
   * min(reconcile deadline, idle deadline). A passed idle deadline only counts without pending work
   * (it then means "delete now"); with pending work the DO is never deleted, so the next deadline
   * is the reconcile interval, never a time in the past.
   */
  private next(pending: boolean): number {
    const now = this.now();
    const idle = this.idleDeadline();
    if (!pending) return Math.max(idle, now + 1);
    const reconcile = now + this.cfg.reconcileMs;
    return idle > now ? Math.min(reconcile, idle) : reconcile;
  }

  /** After a request: move the alarm earlier if needed, never later. */
  async armAfterRequest(pending: boolean): Promise<void> {
    const next = this.next(pending);
    const current = await this.storage.getAlarm();
    if (current === null || next < current) await this.storage.setAlarm(next);
  }

  /** At the end of the alarm handler: the slot is free, set the next minimum. */
  async rearm(pending: boolean): Promise<void> {
    await this.storage.setAlarm(this.next(pending));
  }

  async state(): Promise<AlarmState> {
    const last = this.lastActivityAt();
    return { alarmAt: await this.storage.getAlarm(), lastActivityAt: last, idleDeadline: last === null ? null : last + this.cfg.idleTtlMs };
  }

  /** Idle-tenant deletion of this DO (D-11(a), D-13(a)): alarm first, then every row. */
  async deleteSelf(): Promise<void> {
    await this.storage.deleteAlarm();
    await this.storage.deleteAll();
  }
}

/**
 * Pending work of a provider-schema store (a primitive provider, or a composite's customer-facing
 * rentals): an unexpired hold, a payment being settled or unresolved, a confirmed payment not yet
 * verified on the (mock) chain, an open renewal. An expired hold or quote is not pending work: it
 * ends lazily on the next read, as on Node.
 */
export function providerPending(db: SqlPort, nowSec: number): boolean {
  const one = (sql: string, ...p: (string | number)[]) => db.prepare(sql).get(...p) !== undefined;
  return (
    one("SELECT 1 FROM rentals WHERE (state = 'HELD' AND hold_until > ?) OR state IN ('SETTLING','UNKNOWN') LIMIT 1", nowSec) ||
    one("SELECT 1 FROM renewals WHERE (state = 'QUOTED' AND quote_until > ?) OR state IN ('SETTLING','UNKNOWN') LIMIT 1", nowSec) ||
    one(
      "SELECT 1 FROM payment_events WHERE status IN ('settling','unknown') OR (status IN ('confirmed','refund_due') AND chain_verified_at IS NULL) LIMIT 1",
    )
  );
}
