// Rental service: reservation, x402 activation/renewal (manual facilitator settlement),
// release, evidence view and token introspection. All state changes go through
// `immediate()` transactions; settle is called only by the request that won the txid claim.

import { timingSafeEqual } from "node:crypto";
import {
  computeExpiry,
  DomainError,
  decideActivation,
  decideRenewal,
  type EndReason,
  isAccessValid,
  isOccupying,
  lazyTransition,
  OCCUPYING_STATES,
  type PaymentEvent,
  type PaymentKind,
  priceFor,
  type Renewal,
  type Rental,
  type Resource,
} from "@payg/rental-domain";
import { isValidAlgorandAddress } from "@x402/avm";
import type { PaymentPayload, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { type ChainClient, type ChainTx, matchesPayment } from "./chain.ts";
import { type Db, immediate, isUniqueViolation } from "./db.ts";
import { HEADER_PAYMENT_REQUIRED, HEADER_PAYMENT_RESPONSE, type InspectedPayment, type PaymentGateway } from "./payments.ts";
import { type Clock, fail, type HttpResult, type Logger, newId, newSecret, ok, sha256 } from "./util.ts";

export interface ServiceConfig {
  /** Do not start settlement this close to holdUntil (s). */
  settleSafetySec: number;
  /** Refuse renewal quotes/payments this close to exclusiveUntil (s). */
  renewSafetySec: number;
  quoteSec: number;
  /**
   * Task 011.0: which evidence vocabulary this provider may use. "mock" (the only mode enabled
   * until Gate E1): settlement is simulated, evidence is recorded as source "mock", no round is
   * recorded and no explorer URL is ever produced. "testnet"/"mainnet" are reserved: they use
   * chain evidence (source "chain", confirmed round, explorer URL) and are refused at wiring time.
   */
  settlementMode: SettlementMode;
  /** Explorer link builder; used only outside mock mode. */
  explorerTxUrl?: (txId: string) => string;
  /** After facilitator success, how long to wait for the tx to be visible on-chain. */
  chainConfirm: { attempts: number; delayMs: number };
}

type Row = Record<string, any>;

export type SettlementMode = "mock" | "testnet" | "mainnet";
/** The mode marker carried by provider views and MCP results. */
export const modeMarker = (m: SettlementMode) => m.toUpperCase() as "MOCK" | "TESTNET" | "MAINNET";

const toRental = (r: Row): Rental => ({
  rentalId: r.rental_id,
  resourceId: r.resource_id,
  agentRef: r.agent_ref,
  payer: r.payer,
  durationSec: r.duration_sec,
  amount: r.amount,
  state: r.state,
  holdUntil: r.hold_until,
  activatedAt: r.activated_at,
  exclusiveUntil: r.exclusive_until,
  endedAt: r.ended_at,
  endReason: r.end_reason,
  createdAt: r.created_at,
});
const toRenewal = (r: Row): Renewal => ({
  renewalId: r.renewal_id,
  rentalId: r.rental_id,
  durationSec: r.duration_sec,
  amount: r.amount,
  quoteUntil: r.quote_until,
  state: r.state,
  paymentTxId: r.payment_tx_id,
  previousUntil: r.previous_until,
  newUntil: r.new_until,
  createdAt: r.created_at,
});
export const toPayment = (r: Row): PaymentEvent => ({
  paymentId: r.payment_id,
  txId: r.tx_id,
  rentalId: r.rental_id,
  renewalId: r.renewal_id,
  kind: r.kind,
  payer: r.payer,
  payTo: r.pay_to,
  asaId: r.asa_id,
  amount: r.amount,
  network: r.network,
  firstValid: r.first_valid,
  lastValid: r.last_valid,
  status: r.status,
  settledAt: r.settled_at,
  confirmedRound: r.confirmed_round,
  evidenceSource: r.evidence_source,
  failureReason: r.failure_reason,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/**
 * Optional orchestration hooks (Task 007.3). A Composite Provider wraps a RentalService for its
 * customer-facing rentals and uses these to record the customer payment durably before settlement.
 */
export interface ServiceHooks {
  /**
   * Runs inside the activation claim transaction, before the rental leaves HELD and before
   * settlement. Returning an HttpResult refuses the payment (nothing is claimed or settled).
   */
  onActivationClaim?: (rentalId: string, txId: string) => HttpResult | null;
}

/** What the payment pipeline needs to know about the thing being paid for. */
interface PayTarget {
  kind: PaymentKind;
  rentalId: string;
  renewalId: string | null;
  payer: string;
  amount: string;
  description: string;
}

/** 32 bytes, canonical base64url without padding (43 chars). */
export function isValidRenterKey(k: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(k)) return false;
  const bytes = Buffer.from(k, "base64url");
  return bytes.length === 32 && bytes.toString("base64url") === k;
}

/** Constant-time comparison of two hex digests. */
function hashEqual(a: unknown, b: string): boolean {
  if (typeof a !== "string") return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export class RentalService {
  /** txids whose settle call is in flight in THIS process (the reconciler skips them). */
  readonly inflight = new Set<string>();
  private readonly catalog: Map<string, Resource>;

  constructor(
    private readonly db: Db,
    private readonly gateway: PaymentGateway,
    resources: Resource[],
    private readonly cfg: ServiceConfig,
    private readonly now: Clock,
    private readonly log: Logger,
    private readonly chain: ChainClient,
    private readonly hooks: ServiceHooks = {},
  ) {
    this.catalog = new Map(resources.map((r) => [r.resourceId, r]));
  }

  // ---------------------------------------------------------------- helpers
  private trace(event: string, ids: { rentalId?: string; renewalId?: string; txId?: string }, detail?: object) {
    this.db
      .prepare("INSERT INTO app_trace (at, rental_id, renewal_id, tx_id, event, detail) VALUES (?,?,?,?,?,?)")
      .run(this.now(), ids.rentalId ?? null, ids.renewalId ?? null, ids.txId ?? null, event, detail ? JSON.stringify(detail) : null);
    this.log.info(event, { ...ids, ...detail });
  }

  private rentalRow(rentalId: string): Row | undefined {
    return this.db.prepare("SELECT * FROM rentals WHERE rental_id = ?").get(rentalId) as Row | undefined;
  }
  private renewalRow(renewalId: string): Row | undefined {
    return this.db.prepare("SELECT * FROM renewals WHERE renewal_id = ?").get(renewalId) as Row | undefined;
  }
  private paymentByTx(txId: string): Row | undefined {
    return this.db.prepare("SELECT * FROM payment_events WHERE tx_id = ?").get(txId) as Row | undefined;
  }
  private liveActivation(rentalId: string): Row | undefined {
    return this.db
      .prepare("SELECT * FROM payment_events WHERE rental_id = ? AND kind = 'activation' AND status IN ('settling','unknown','confirmed')")
      .get(rentalId) as Row | undefined;
  }

  /** A renewal payment of this rental is SETTLING/UNKNOWN (outcome not yet known). */
  private renewalPending(rentalId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM renewals WHERE rental_id = ? AND state IN ('SETTLING','UNKNOWN')").get(rentalId);
  }

  /**
   * Apply lazy time-based transitions. Must run inside a write transaction. An ACTIVE rental with
   * an unresolved renewal is not ended at exclusiveUntil (Task 004.2): it keeps its resource, its
   * token is not revoked, but access is denied by isAccessValid until the renewal is applied.
   */
  private refreshRental(row: Row): Row {
    const t = lazyTransition(toRental(row), this.now(), row.state === "ACTIVE" && this.renewalPending(row.rental_id));
    if (!t) return row;
    const at = t.endReason === "expired" ? row.exclusive_until : row.hold_until;
    this.db
      .prepare("UPDATE rentals SET state = ?, end_reason = ?, ended_at = ?, updated_at = ? WHERE rental_id = ? AND state = ?")
      .run(t.state, t.endReason, at, this.now(), row.rental_id, row.state);
    if (t.state === "ENDED") this.revokeTokens(row.rental_id);
    this.trace(`rental.${t.state.toLowerCase()}`, { rentalId: row.rental_id }, { reason: t.endReason });
    return this.rentalRow(row.rental_id) as Row;
  }

  private refreshRenewal(row: Row): Row {
    if (row.state === "QUOTED" && this.now() >= row.quote_until) {
      this.db
        .prepare("UPDATE renewals SET state = 'EXPIRED', updated_at = ? WHERE renewal_id = ? AND state = 'QUOTED'")
        .run(this.now(), row.renewal_id);
      return this.renewalRow(row.renewal_id) as Row;
    }
    return row;
  }

  private revokeTokens(rentalId: string) {
    this.db.prepare("UPDATE access_tokens SET revoked_at = ? WHERE rental_id = ? AND revoked_at IS NULL").run(this.now(), rentalId);
  }

  /** Issue the single access token for an ACTIVE rental if none was issued yet. */
  private issueTokenIfAbsent(rental: Row): string | null {
    const exists = this.db.prepare("SELECT 1 FROM access_tokens WHERE rental_id = ?").get(rental.rental_id);
    if (exists) return null;
    const token = newSecret("at");
    this.db
      .prepare("INSERT INTO access_tokens (token_hash, rental_id, resource_id, issued_at) VALUES (?,?,?,?)")
      .run(sha256(token), rental.rental_id, rental.resource_id, this.now());
    this.trace("token.issued", { rentalId: rental.rental_id });
    return token;
  }

  /** renterKey auth. Missing → 401; wrong key or unknown rental → 404 (no existence oracle). */
  private authRental(rentalId: string, renterKey: string | undefined): Row | HttpResult {
    if (!renterKey) return fail(401, "UNAUTHORIZED", "X-Renter-Key required");
    const row = this.rentalRow(rentalId);
    if (!row || !hashEqual(row.renter_key_hash, sha256(renterKey))) return fail(404, "NOT_FOUND");
    return row;
  }

  private paymentSummary(p: Row) {
    return {
      txId: p.tx_id,
      amount: p.amount,
      asaId: p.asa_id,
      status: p.status,
      explorerUrl: this.explorerUrl(p),
    };
  }

  private rentalSummary(r: Row) {
    return {
      rentalId: r.rental_id,
      resourceId: r.resource_id,
      state: r.state,
      payer: r.payer,
      amount: r.amount,
      holdUntil: r.hold_until,
      activatedAt: r.activated_at,
      exclusiveUntil: r.exclusive_until,
      endedAt: r.ended_at,
      endReason: r.end_reason,
    };
  }

  // ---------------------------------------------------------------- catalogue
  private occupancy(resourceId: string) {
    // Non-exclusive resources are never "occupied" by another rental.
    if (!this.catalog.get(resourceId)?.exclusive) return { available: true, occupiedUntil: null as number | null };
    const rows = this.db
      .prepare(`SELECT * FROM rentals WHERE resource_id = ? AND state IN (${OCCUPYING_STATES.map(() => "?").join(",")})`)
      .all(resourceId, ...OCCUPYING_STATES) as Row[];
    const live = rows.map(toRental).filter((r) => isOccupying(r, this.now(), this.renewalPending(r.rentalId)));
    if (live.length === 0) return { available: true, occupiedUntil: null as number | null };
    const r = live[0];
    return { available: false, occupiedUntil: r.state === "ACTIVE" ? r.exclusiveUntil : r.state === "HELD" ? r.holdUntil : null };
  }

  listResources(): HttpResult {
    return ok(
      200,
      [...this.catalog.values()].map((r) => {
        const occ = this.occupancy(r.resourceId);
        return { ...r, available: r.available && occ.available, occupiedUntil: occ.occupiedUntil };
      }),
    );
  }

  getResource(resourceId: string): HttpResult {
    const r = this.catalog.get(resourceId);
    if (!r) return fail(404, "NOT_FOUND");
    const occ = this.occupancy(resourceId);
    return ok(200, { ...r, available: r.available && occ.available, occupiedUntil: occ.occupiedUntil });
  }

  /**
   * C4-F1: replace the published terms of an existing catalogue entry (a composite refreshes its
   * customer quote). Only NEW reservations use them: a reservation keeps the amount it recorded.
   */
  replaceResource(r: Resource): void {
    if (!this.catalog.has(r.resourceId)) throw new Error(`unknown resource ${r.resourceId}`);
    this.catalog.set(r.resourceId, r);
  }

  /** C4-F1: the rental an idempotent reserve replay (same agentRef + idempotencyKey) would return, if any. */
  priorReservation(agentRef: string, idempotencyKey: unknown): string | null {
    if (typeof idempotencyKey !== "string") return null;
    const row = this.db
      .prepare("SELECT rental_id FROM rentals WHERE agent_ref = ? AND idempotency_key = ?")
      .get(agentRef, idempotencyKey) as Row | undefined;
    return row ? (row.rental_id as string) : null;
  }

  // ---------------------------------------------------------------- reserve
  /**
   * Reserve with a client-generated renterKey (Task 005.1): 32 random bytes, base64url (43 chars,
   * no padding), sent in X-Renter-Key. Only SHA-256(renterKey) is stored; the key is never
   * returned or logged. An idempotent retry must present the same key (proof of possession).
   */
  reserve(
    input: { resourceId?: unknown; durationSec?: unknown; payer?: unknown; idempotencyKey?: unknown },
    agentRef: string,
    renterKey: string | undefined,
  ): HttpResult {
    if (!renterKey) return fail(401, "UNAUTHORIZED", "X-Renter-Key required (client-generated, 32 random bytes, base64url)");
    if (!isValidRenterKey(renterKey))
      return fail(400, "INVALID_RENTER_KEY", "X-Renter-Key must be 32 random bytes, base64url without padding");
    const renterKeyHash = sha256(renterKey);
    const { resourceId, durationSec, payer, idempotencyKey } = input;
    if (
      typeof resourceId !== "string" ||
      typeof idempotencyKey !== "string" ||
      idempotencyKey.length === 0 ||
      idempotencyKey.length > 128
    ) {
      return fail(400, "BAD_REQUEST", "resourceId and idempotencyKey are required");
    }
    if (typeof payer !== "string" || !isValidAlgorandAddress(payer)) return fail(422, "INVALID_PAYER");
    if (typeof durationSec !== "number") return fail(422, "INVALID_DURATION");
    const resource = this.catalog.get(resourceId);
    if (!resource) return fail(404, "NOT_FOUND");
    if (!resource.available) return fail(423, "UNAVAILABLE");
    let amount: bigint;
    try {
      amount = priceFor(resource, durationSec);
    } catch (e) {
      return fail(422, e instanceof DomainError ? e.code : "INVALID_DURATION");
    }
    const requestHash = sha256(JSON.stringify([resourceId, durationSec, payer]));

    try {
      return immediate(this.db, () => {
        const prior = this.db.prepare("SELECT * FROM rentals WHERE agent_ref = ? AND idempotency_key = ?").get(agentRef, idempotencyKey) as
          | Row
          | undefined;
        if (prior) {
          if (prior.renter_key_hash !== renterKeyHash) return fail(409, "CONFLICT", "idempotencyKey reused with a different renterKey");
          if (prior.request_hash !== requestHash) return fail(409, "CONFLICT", "idempotencyKey reused with different arguments");
          const cur = this.refreshRental(prior);
          return ok(200, { ...this.reserveBody(cur, resource), duplicateOf: cur.rental_id });
        }
        // One renterKey per reservation (renter_key_hash is UNIQUE).
        if (this.db.prepare("SELECT 1 FROM rentals WHERE renter_key_hash = ?").get(renterKeyHash)) {
          return fail(409, "CONFLICT", "renterKey already used for another reservation; generate a new one per reservation");
        }
        // Lazily end stale occupants, then check I1.
        const occupants = this.db
          .prepare(`SELECT * FROM rentals WHERE resource_id = ? AND state IN ('HELD','SETTLING','UNKNOWN','ACTIVE')`)
          .all(resourceId) as Row[];
        for (const o of occupants) {
          const cur = this.refreshRental(o);
          if (resource.exclusive && isOccupying(toRental(cur), this.now(), this.renewalPending(cur.rental_id))) {
            return fail(409, "OCCUPIED", "resource is held by another rental", {
              occupiedUntil: cur.state === "ACTIVE" ? cur.exclusive_until : cur.state === "HELD" ? cur.hold_until : null,
            });
          }
        }
        const rentalId = newId("rnt");
        const now = this.now();
        this.db
          .prepare(
            `INSERT INTO rentals (rental_id, resource_id, exclusive, agent_ref, payer, duration_sec, amount, state, hold_until,
              renter_key_hash, idempotency_key, request_hash, created_at, updated_at)
             VALUES (?,?,?,?,?,?,?,'HELD',?,?,?,?,?,?)`,
          )
          .run(
            rentalId,
            resourceId,
            resource.exclusive ? 1 : 0,
            agentRef,
            payer,
            durationSec,
            amount.toString(),
            now + resource.holdSec,
            renterKeyHash,
            idempotencyKey,
            requestHash,
            now,
            now,
          );
        this.trace("rental.held", { rentalId }, { resourceId, durationSec, payer });
        const row = this.rentalRow(rentalId) as Row;
        return ok(201, this.reserveBody(row, resource));
      });
    } catch (e) {
      if (isUniqueViolation(e)) return fail(409, "OCCUPIED", "resource is held by another rental");
      throw e;
    }
  }

  private reserveBody(r: Row, resource: Resource) {
    return {
      rentalId: r.rental_id,
      state: r.state,
      amount: r.amount,
      payTo: resource.payTo,
      asset: resource.asset,
      holdUntil: r.hold_until,
    };
  }

  // ---------------------------------------------------------------- shared payment pipeline
  /**
   * verify → pre-settlement validation → atomic claim (→ SETTLING) → settle → confirm.
   * `claim` must run the conditional state transition; it is executed inside the same
   * immediate transaction as the payment_events INSERT (UNIQUE tx_id).
   */
  private async pay(
    target: PayTarget,
    header: string | undefined,
    url: string,
    claim: (p: InspectedPayment) => HttpResult | null,
    onDuplicate: (existing: Row, txId: string) => HttpResult,
    onConfirmed: (payment: Row) => HttpResult,
  ): Promise<HttpResult> {
    const reqs = await this.gateway.requirements(target.amount);
    const required = async (status: number, code: string) => {
      const h = await this.gateway.paymentRequiredHeader(reqs, url, target.description, code === "PAYMENT_REQUIRED" ? undefined : code);
      return { ...fail(status, code), headers: { [HEADER_PAYMENT_REQUIRED]: h } };
    };
    if (!header) return required(402, "PAYMENT_REQUIRED");
    const payload = this.gateway.decode(header);
    if (!payload) return required(402, "INVALID_PAYMENT_HEADER");
    const req = this.gateway.match(reqs, payload);
    if (!req) return required(402, "NO_MATCHING_REQUIREMENTS");
    const insp = this.gateway.inspect(payload, req, BigInt(target.amount));
    if (!insp.ok) return required(402, insp.code);
    const p = insp.payment;

    // A txid we already know: answer from stored state, never settle again.
    const known = this.paymentByTx(p.txId);
    if (known) return onDuplicate(known, p.txId);
    if (p.sender !== target.payer) {
      this.trace(
        "payment.rejected",
        { rentalId: target.rentalId, renewalId: target.renewalId ?? undefined, txId: p.txId },
        { reason: "PAYER_MISMATCH" },
      );
      return fail(409, "PAYER_MISMATCH", "payment sender does not match the declared payer");
    }

    const verified = await this.gateway.verify(payload, req);
    if (!verified.ok) {
      this.trace("payment.verify_failed", { rentalId: target.rentalId, txId: p.txId }, { reason: verified.reason });
      return required(402, "VERIFY_FAILED");
    }

    // Atomic claim.
    let claimResult: HttpResult | null | "won";
    try {
      claimResult = immediate(this.db, () => {
        const dup = this.paymentByTx(p.txId);
        if (dup) return onDuplicate(dup, p.txId);
        const blocked = claim(p);
        if (blocked) return blocked;
        const now = this.now();
        this.db
          .prepare(
            `INSERT INTO payment_events (payment_id, tx_id, rental_id, renewal_id, kind, payer, pay_to, asa_id, amount, network,
               first_valid, last_valid, status, created_at, updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'settling',?,?)`,
          )
          .run(
            newId("pay"),
            p.txId,
            target.rentalId,
            target.renewalId,
            target.kind,
            p.sender,
            p.receiver,
            p.asaId,
            p.amount.toString(),
            this.gateway.cfg.network,
            p.firstValid,
            p.lastValid,
            now,
            now,
          );
        this.trace(
          "payment.claimed",
          { rentalId: target.rentalId, renewalId: target.renewalId ?? undefined, txId: p.txId },
          { kind: target.kind },
        );
        return "won" as const;
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      const dup = this.paymentByTx(p.txId);
      claimResult = dup ? onDuplicate(dup, p.txId) : fail(409, "PAYMENT_IN_PROGRESS", "another payment is being settled");
    }
    if (claimResult !== "won") return claimResult as HttpResult;

    // Only the claim winner reaches this point. settle is called exactly once, never retried.
    this.inflight.add(p.txId);
    try {
      this.trace("payment.settle_start", { rentalId: target.rentalId, txId: p.txId });
      const outcome = await this.gateway.settle(payload as PaymentPayload, req as PaymentRequirements, p.txId);
      if (outcome.outcome === "unresolved") {
        immediate(this.db, () => this.markUnresolved(p.txId, outcome.reason));
        return ok(202, { state: "UNKNOWN", txId: p.txId, message: "settlement outcome unknown; reconciling by txid. Do not re-sign." });
      }
      // Facilitator evidence is recorded separately; the rental clock comes from the chain.
      immediate(this.db, () => this.recordFacilitatorSuccess(p.txId, outcome.response));
      const chained = await this.awaitChainEvidence(p.txId);
      if (chained.kind === "confirmed") {
        return immediate(this.db, () => onConfirmed(this.confirmFromChain(p.txId, chained.tx)));
      }
      immediate(this.db, () => this.markUnresolved(p.txId, chained.reason));
      return ok(202, {
        state: "UNKNOWN",
        txId: p.txId,
        message: "facilitator reported success; waiting for on-chain confirmation. Do not re-sign.",
      });
    } finally {
      this.inflight.delete(p.txId);
    }
  }

  private recordFacilitatorSuccess(txId: string, res: SettleResponse) {
    this.db
      .prepare("UPDATE payment_events SET settle_response = ?, facilitator_settled_at = ?, updated_at = ? WHERE tx_id = ?")
      .run(JSON.stringify(res), this.now(), this.now(), txId);
    this.trace("payment.facilitator_success", { txId });
  }

  /** Bounded wait for the exact transaction on the verified network. Never resubmits. */
  private async awaitChainEvidence(txId: string): Promise<{ kind: "confirmed"; tx: ChainTx } | { kind: "unresolved"; reason: string }> {
    const p = this.paymentByTx(txId) as Row;
    let last = "chain_unavailable";
    for (let i = 0; i < Math.max(1, this.cfg.chainConfirm.attempts); i++) {
      if (i > 0 && this.cfg.chainConfirm.delayMs > 0) await new Promise((r) => setTimeout(r, this.cfg.chainConfirm.delayMs));
      const res = await this.chain.lookup(txId);
      if (res.status === "found") {
        if (matchesPayment(res.tx, p)) return { kind: "confirmed", tx: res.tx };
        this.log.warn("evidence.discrepancy", { txId, reason: "chain_details_mismatch_after_facilitator_success" });
        return { kind: "unresolved", reason: "chain_mismatch" };
      }
      last = res.status === "error" ? `chain_error:${res.reason}` : `awaiting_chain_confirmation:${res.status}`;
    }
    return { kind: "unresolved", reason: last.slice(0, 200) };
  }

  /**
   * Apply verified on-chain evidence: the block timestamp is the canonical settlement time
   * for both the direct path and reconciliation. Runs inside a transaction.
   */
  confirmFromChain(txId: string, tx: ChainTx): Row {
    // Mock mode: the "chain" is the local mock ledger. Its round is simulated, so it is not
    // recorded and the evidence source is "mock" (Task 011.0).
    if (this.isMock) this.confirm(txId, tx.roundTime, "mock", null);
    else this.confirm(txId, tx.roundTime, "chain", tx.confirmedRound);
    this.db.prepare("UPDATE payment_events SET chain_verified_at = ? WHERE tx_id = ?").run(this.now(), txId);
    return this.paymentByTx(txId) as Row;
  }

  /** PAYMENT-RESPONSE for a settled payment: the facilitator's stored response, replayed exactly. */
  private paymentResponseHeaders(p: Row | undefined): Record<string, string> | undefined {
    if (!p || !["confirmed", "refund_due", "refunded"].includes(p.status)) return undefined;
    const res: SettleResponse = p.settle_response
      ? JSON.parse(p.settle_response)
      : { success: true, transaction: p.tx_id, network: p.network, payer: p.payer }; // chain-only confirmation
    return { [HEADER_PAYMENT_RESPONSE]: this.gateway.paymentResponseHeader(res) };
  }

  // ---------------------------------------------------------------- lifecycle transitions (shared with reconciler)
  /** settling → unknown. Rental/renewal SETTLING → UNKNOWN. Runs inside a transaction. */
  markUnresolved(txId: string, reason: string) {
    const p = this.paymentByTx(txId);
    if (p?.status !== "settling") return;
    const now = this.now();
    this.db
      .prepare("UPDATE payment_events SET status = 'unknown', failure_reason = ?, updated_at = ? WHERE tx_id = ?")
      .run(reason, now, txId);
    if (p.kind === "activation") {
      this.db
        .prepare("UPDATE rentals SET state = 'UNKNOWN', updated_at = ? WHERE rental_id = ? AND state = 'SETTLING'")
        .run(now, p.rental_id);
    } else {
      this.db
        .prepare("UPDATE renewals SET state = 'UNKNOWN', updated_at = ? WHERE renewal_id = ? AND state = 'SETTLING'")
        .run(now, p.renewal_id);
    }
    this.trace("payment.unknown", { rentalId: p.rental_id, renewalId: p.renewal_id ?? undefined, txId }, { reason });
  }

  /**
   * Confirmed settlement at settledAt. Activates/extends only if still eligible, otherwise
   * refund_due (no access). Idempotent. Runs inside a transaction. Returns the payment row.
   */
  confirm(txId: string, settledAt: number, source: "facilitator" | "chain" | "mock", round: number | null): Row {
    const p = this.paymentByTx(txId) as Row;
    if (p.status !== "settling" && p.status !== "unknown") return p;
    const now = this.now();
    const setPayment = (status: string) =>
      this.db
        .prepare(
          "UPDATE payment_events SET status = ?, settled_at = ?, confirmed_round = COALESCE(?, confirmed_round), evidence_source = ?, updated_at = ? WHERE tx_id = ?",
        )
        .run(status, settledAt, round, source, now, txId);

    if (p.kind === "activation") {
      const r = this.rentalRow(p.rental_id) as Row;
      const d =
        r.state === "SETTLING" || r.state === "UNKNOWN" ? decideActivation(toRental(r), settledAt) : ({ outcome: "refund_due" } as const);
      if (d.outcome === "activate") {
        setPayment("confirmed");
        this.db
          .prepare("UPDATE rentals SET state = 'ACTIVE', activated_at = ?, exclusive_until = ?, updated_at = ? WHERE rental_id = ?")
          .run(settledAt, d.exclusiveUntil, now, p.rental_id);
        this.trace("rental.active", { rentalId: p.rental_id, txId }, { exclusiveUntil: d.exclusiveUntil, source });
      } else {
        setPayment("refund_due");
        if (r.state === "SETTLING" || r.state === "UNKNOWN") {
          this.db
            .prepare("UPDATE rentals SET state = 'EXPIRED', end_reason = 'hold_expired', ended_at = ?, updated_at = ? WHERE rental_id = ?")
            .run(Math.min(now, r.hold_until), now, p.rental_id);
        }
        this.trace("payment.refund_due", { rentalId: p.rental_id, txId }, { settledAt, holdUntil: r.hold_until });
      }
    } else {
      const rn = this.renewalRow(p.renewal_id) as Row;
      const rental = this.rentalRow(p.rental_id) as Row;
      const d = decideRenewal(toRental(rental), toRenewal(rn), settledAt);
      if (d.outcome === "apply") {
        setPayment("confirmed");
        this.db
          .prepare("UPDATE renewals SET state = 'APPLIED', previous_until = ?, new_until = ?, updated_at = ? WHERE renewal_id = ?")
          .run(d.previousUntil, d.newUntil, now, rn.renewal_id);
        this.db.prepare("UPDATE rentals SET exclusive_until = ?, updated_at = ? WHERE rental_id = ?").run(d.newUntil, now, p.rental_id);
        this.trace(
          "renewal.applied",
          { rentalId: p.rental_id, renewalId: rn.renewal_id, txId },
          { previousUntil: d.previousUntil, newUntil: d.newUntil },
        );
      } else {
        setPayment("refund_due");
        this.db.prepare("UPDATE renewals SET state = 'REFUND_DUE', updated_at = ? WHERE renewal_id = ?").run(now, rn.renewal_id);
        this.trace("payment.refund_due", { rentalId: p.rental_id, renewalId: rn.renewal_id, txId }, { settledAt });
      }
      // The renewal is resolved: a deferred expiry (if any) now applies.
      this.refreshRental(this.rentalRow(p.rental_id) as Row);
    }
    return this.paymentByTx(txId) as Row;
  }

  /** Definitive failure (proven absent after lastValid). Runs inside a transaction. */
  markFailed(txId: string, reason: string) {
    const p = this.paymentByTx(txId);
    if (!p || (p.status !== "settling" && p.status !== "unknown")) return;
    const now = this.now();
    this.db
      .prepare("UPDATE payment_events SET status = 'failed', failure_reason = ?, updated_at = ? WHERE tx_id = ?")
      .run(reason, now, txId);
    if (p.kind === "activation") {
      const r = this.rentalRow(p.rental_id) as Row;
      if (r.state === "SETTLING" || r.state === "UNKNOWN") {
        if (now < r.hold_until) {
          this.db.prepare("UPDATE rentals SET state = 'HELD', updated_at = ? WHERE rental_id = ?").run(now, p.rental_id);
        } else {
          this.db
            .prepare("UPDATE rentals SET state = 'EXPIRED', end_reason = 'hold_expired', ended_at = ?, updated_at = ? WHERE rental_id = ?")
            .run(r.hold_until, now, p.rental_id);
        }
      }
    } else {
      const rn = this.renewalRow(p.renewal_id) as Row;
      if (rn.state === "SETTLING" || rn.state === "UNKNOWN") {
        const next = now < rn.quote_until ? "QUOTED" : "EXPIRED";
        this.db
          .prepare("UPDATE renewals SET state = ?, payment_tx_id = NULL, updated_at = ? WHERE renewal_id = ?")
          .run(next, now, rn.renewal_id);
      }
      // No longer pending: normal expiry resumes (end, revoke token, release resource).
      this.refreshRental(this.rentalRow(p.rental_id) as Row);
    }
    this.trace("payment.failed", { rentalId: p.rental_id, renewalId: p.renewal_id ?? undefined, txId }, { reason });
  }

  // ---------------------------------------------------------------- activation
  private activeResponse(r: Row): HttpResult {
    const token = this.issueTokenIfAbsent(r);
    const payment = this.liveActivation(r.rental_id);
    const body: Record<string, unknown> = {
      rental: this.rentalSummary(r),
      accessTokenIssued: true,
      payment: payment ? this.paymentSummary(payment) : null,
    };
    if (token) body.accessToken = token;
    return ok(200, body, this.paymentResponseHeaders(payment));
  }

  /** Response for a rental that is not payable right now (or a repeat of a known payment). */
  private activationState(r: Row, txId: string | null): HttpResult {
    const live = this.liveActivation(r.rental_id);
    const sameTx = !txId || (live && live.tx_id === txId);
    switch (r.state) {
      case "ACTIVE":
        return sameTx ? this.activeResponse(r) : fail(409, "ALREADY_ACTIVE", "rental is already paid; this payment was not settled");
      case "SETTLING":
      case "UNKNOWN":
        return sameTx
          ? ok(202, { state: r.state, txId: live?.tx_id ?? null, message: "settlement in progress; do not re-sign" })
          : fail(409, "PAYMENT_IN_PROGRESS", "another payment for this rental is unresolved");
      case "EXPIRED": {
        const refund = this.db
          .prepare("SELECT tx_id FROM payment_events WHERE rental_id = ? AND kind = 'activation' AND status IN ('refund_due','refunded')")
          .get(r.rental_id) as Row | undefined;
        return fail(410, "HOLD_EXPIRED", "hold expired", refund ? { refund: { status: "due", txId: refund.tx_id } } : undefined);
      }
      case "ENDED":
        return fail(409, "NOT_PAYABLE", "rental has ended");
      default:
        return fail(409, "NOT_PAYABLE");
    }
  }

  async activate(rentalId: string, renterKey: string | undefined, header: string | undefined, url: string): Promise<HttpResult> {
    const auth = this.authRental(rentalId, renterKey);
    if ("status" in auth && "body" in auth) return auth as HttpResult;
    const headerTx = header ? this.peekTxId(header) : null;

    const pre = immediate(this.db, () => {
      const r = this.refreshRental(auth as Row);
      if (r.state === "ACTIVE") return this.activationState(r, headerTx);
      if (r.state !== "HELD") return this.activationState(r, headerTx);
      if (this.now() >= r.hold_until - this.cfg.settleSafetySec) return fail(410, "HOLD_EXPIRED", "hold too close to expiry to settle");
      return null;
    });
    if (pre) return pre;
    const r0 = this.rentalRow(rentalId) as Row;

    return this.pay(
      { kind: "activation", rentalId, renewalId: null, payer: r0.payer, amount: r0.amount, description: `rental ${rentalId}` },
      header,
      url,
      (p) => {
        const r = this.refreshRental(this.rentalRow(rentalId) as Row);
        if (r.state !== "HELD") return this.activationState(r, headerTx);
        if (this.now() >= r.hold_until - this.cfg.settleSafetySec) return fail(410, "HOLD_EXPIRED", "hold too close to expiry to settle");
        const blocked = this.hooks.onActivationClaim?.(rentalId, p.txId) ?? null;
        if (blocked) return blocked;
        const changed = this.db
          .prepare("UPDATE rentals SET state = 'SETTLING', updated_at = ? WHERE rental_id = ? AND state = 'HELD'")
          .run(this.now(), rentalId).changes;
        return changed === 1 ? null : fail(409, "PAYMENT_IN_PROGRESS");
      },
      (existing) => {
        if (existing.rental_id !== rentalId || existing.kind !== "activation")
          return fail(409, "TX_ALREADY_USED", "transaction already used for another payment");
        if (existing.status === "failed") return fail(409, "TX_FAILED", "this transaction is proven absent; a new signature is required");
        return this.activationState(this.rentalRow(rentalId) as Row, existing.tx_id);
      },
      (payment) => {
        const r = this.rentalRow(rentalId) as Row;
        if (payment.status === "confirmed" && r.state === "ACTIVE") return this.activeResponse(r);
        return {
          ...fail(410, "HOLD_EXPIRED", "payment confirmed after the hold expired; refund due", {
            refund: { status: "due", txId: payment.tx_id },
          }),
          headers: this.paymentResponseHeaders(payment),
        };
      },
    );
  }

  /** Best-effort txid of a payment header, for idempotent repeats. Never trusted for auth. */
  private peekTxId(header: string): string | null {
    const payload = this.gateway.decode(header);
    if (!payload) return null;
    const inner = payload.payload as { paymentGroup?: string[]; paymentIndex?: number };
    try {
      const g = inner.paymentGroup?.[inner.paymentIndex ?? -1];
      if (!g) return null;
      return this.gateway.txIdOf(g);
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- renewal
  quoteRenewal(rentalId: string, renterKey: string | undefined, input: { durationSec?: unknown; idempotencyKey?: unknown }): HttpResult {
    const auth = this.authRental(rentalId, renterKey);
    if ("status" in auth && "body" in auth) return auth as HttpResult;
    const { durationSec, idempotencyKey } = input;
    if (typeof idempotencyKey !== "string" || idempotencyKey.length === 0 || idempotencyKey.length > 128) {
      return fail(400, "BAD_REQUEST", "idempotencyKey required");
    }
    if (typeof durationSec !== "number") return fail(422, "INVALID_DURATION");
    const resource = this.catalog.get((auth as Row).resource_id) as Resource;
    let amount: bigint;
    try {
      amount = priceFor(resource, durationSec);
    } catch (e) {
      return fail(422, e instanceof DomainError ? e.code : "INVALID_DURATION");
    }
    try {
      return immediate(this.db, () => {
        const r = this.refreshRental(this.rentalRow(rentalId) as Row);
        const prior = this.db.prepare("SELECT * FROM renewals WHERE rental_id = ? AND idempotency_key = ?").get(rentalId, idempotencyKey) as
          | Row
          | undefined;
        if (prior) {
          if (prior.duration_sec !== durationSec) return fail(409, "CONFLICT", "idempotencyKey reused with different arguments");
          const cur = this.refreshRenewal(prior);
          return ok(200, { ...this.quoteBody(cur, r), duplicateOf: cur.renewal_id });
        }
        if (r.state !== "ACTIVE") return fail(409, "NOT_ACTIVE");
        if (r.exclusive_until - this.now() < this.cfg.renewSafetySec) return fail(409, "TOO_CLOSE_TO_EXPIRY");
        const open = this.db
          .prepare("SELECT renewal_id FROM renewals WHERE rental_id = ? AND state IN ('SETTLING','UNKNOWN')")
          .get(rentalId);
        if (open) return fail(409, "RENEWAL_IN_PROGRESS", "an earlier renewal payment is unresolved");
        const renewalId = newId("rnw");
        const now = this.now();
        this.db
          .prepare(
            `INSERT INTO renewals (renewal_id, rental_id, duration_sec, amount, quote_until, state, idempotency_key, created_at, updated_at)
             VALUES (?,?,?,?,?,'QUOTED',?,?,?)`,
          )
          .run(renewalId, rentalId, durationSec, amount.toString(), now + this.cfg.quoteSec, idempotencyKey, now, now);
        this.trace("renewal.quoted", { rentalId, renewalId }, { durationSec });
        return ok(201, this.quoteBody(this.renewalRow(renewalId) as Row, r));
      });
    } catch (e) {
      if (isUniqueViolation(e)) return fail(409, "CONFLICT");
      throw e;
    }
  }

  private quoteBody(rn: Row, r: Row) {
    return {
      renewalId: rn.renewal_id,
      state: rn.state,
      amount: rn.amount,
      durationSec: rn.duration_sec,
      quoteUntil: rn.quote_until,
      currentUntil: r.exclusive_until,
      projectedUntil: r.exclusive_until ? computeExpiry(r.exclusive_until, this.now(), rn.duration_sec) : null,
    };
  }

  private renewalResult(rn: Row): HttpResult {
    const p = rn.payment_tx_id ? this.paymentByTx(rn.payment_tx_id) : undefined;
    return ok(
      200,
      {
        renewal: { renewalId: rn.renewal_id, state: rn.state, previousUntil: rn.previous_until, newUntil: rn.new_until },
        payment: p ? this.paymentSummary(p) : null,
      },
      this.paymentResponseHeaders(p),
    );
  }

  private renewalState(rn: Row, r: Row, txId: string | null): HttpResult | null {
    const sameTx = !txId || rn.payment_tx_id === txId;
    switch (rn.state) {
      case "APPLIED":
        return sameTx ? this.renewalResult(rn) : fail(409, "RENEWAL_PAYMENT_EXISTS");
      case "SETTLING":
      case "UNKNOWN":
        return sameTx
          ? ok(202, { state: rn.state, txId: rn.payment_tx_id, message: "settlement in progress; do not re-sign" })
          : fail(409, "RENEWAL_PAYMENT_EXISTS");
      case "REFUND_DUE":
        return fail(409, "NOT_ACTIVE", "renewal paid after the rental stopped; refund due", {
          refund: { status: "due", txId: rn.payment_tx_id },
        });
      case "EXPIRED":
        return fail(410, "QUOTE_EXPIRED");
    }
    // QUOTED
    if (r.state !== "ACTIVE") return fail(409, "NOT_ACTIVE");
    if (r.exclusive_until - this.now() < this.cfg.renewSafetySec) return fail(409, "TOO_CLOSE_TO_EXPIRY");
    return null;
  }

  async payRenewal(renewalId: string, renterKey: string | undefined, header: string | undefined, url: string): Promise<HttpResult> {
    const rn0 = this.renewalRow(renewalId);
    if (!renterKey) return fail(401, "UNAUTHORIZED", "X-Renter-Key required");
    if (!rn0) return fail(404, "NOT_FOUND");
    const auth = this.authRental(rn0.rental_id, renterKey);
    if ("status" in auth && "body" in auth) return auth as HttpResult;
    const rentalId = rn0.rental_id as string;
    const headerTx = header ? this.peekTxId(header) : null;

    const pre = immediate(this.db, () => {
      const r = this.refreshRental(this.rentalRow(rentalId) as Row);
      const rn = this.refreshRenewal(this.renewalRow(renewalId) as Row);
      return this.renewalState(rn, r, headerTx);
    });
    if (pre) return pre;
    const r0 = this.rentalRow(rentalId) as Row;

    return this.pay(
      { kind: "renewal", rentalId, renewalId, payer: r0.payer, amount: rn0.amount, description: `renewal ${renewalId}` },
      header,
      url,
      (p) => {
        const r = this.refreshRental(this.rentalRow(rentalId) as Row);
        const rn = this.refreshRenewal(this.renewalRow(renewalId) as Row);
        const blocked = this.renewalState(rn, r, p.txId);
        if (blocked) return blocked;
        const changed = this.db
          .prepare(
            "UPDATE renewals SET state = 'SETTLING', payment_tx_id = ?, updated_at = ? WHERE renewal_id = ? AND state = 'QUOTED' AND payment_tx_id IS NULL",
          )
          .run(p.txId, this.now(), renewalId).changes;
        return changed === 1 ? null : fail(409, "RENEWAL_PAYMENT_EXISTS");
      },
      (existing) => {
        if (existing.renewal_id !== renewalId) return fail(409, "TX_ALREADY_USED", "transaction already used for another payment");
        if (existing.status === "failed") return fail(409, "TX_FAILED", "this transaction is proven absent; a new signature is required");
        const rn = this.renewalRow(renewalId) as Row;
        return this.renewalState(rn, this.rentalRow(rentalId) as Row, existing.tx_id) ?? fail(409, "RENEWAL_PAYMENT_EXISTS");
      },
      (payment) => {
        const rn = this.renewalRow(renewalId) as Row;
        if (payment.status === "confirmed" && rn.state === "APPLIED") return this.renewalResult(rn);
        return {
          ...fail(409, "NOT_ACTIVE", "renewal confirmed after the rental stopped; refund due", {
            refund: { status: "due", txId: payment.tx_id },
          }),
          headers: this.paymentResponseHeaders(payment),
        };
      },
    );
  }

  // ---------------------------------------------------------------- access-token rotation (A3-P1-1)
  /**
   * Replace the rental's single access token with a new one (recovery after a lost activation
   * response). Only a hash is stored, so the original token cannot be returned: each successful
   * call returns a NEW token and invalidates every earlier one. Because access_tokens.rental_id is
   * UNIQUE and the hash is swapped in place inside one IMMEDIATE transaction, exactly one valid
   * token exists at any time, also under concurrent calls (they serialize; the last one wins).
   * If the response is lost, call again. Never moves money; never logs or traces the token.
   */
  rotateAccessToken(rentalId: string, renterKey: string | undefined): HttpResult {
    const auth = this.authRental(rentalId, renterKey);
    if ("status" in auth && "body" in auth) return auth as HttpResult;
    return immediate(this.db, () => {
      const r = this.refreshRental(this.rentalRow(rentalId) as Row);
      if (r.state !== "ACTIVE") {
        if (r.state === "SETTLING" || r.state === "UNKNOWN")
          return fail(409, "PAYMENT_IN_PROGRESS", "activation payment is unresolved; no token can be issued yet");
        if (r.state === "ENDED" || r.state === "EXPIRED") return fail(409, "RENTAL_ENDED", "rental has ended; access cannot be restored");
        return fail(409, "NOT_ACTIVE", "rental is not active");
      }
      const payment = this.db
        .prepare("SELECT 1 FROM payment_events WHERE rental_id = ? AND kind = 'activation' AND status = 'confirmed'")
        .get(rentalId);
      if (!payment) return fail(409, "PAYMENT_NOT_CONFIRMED", "activation payment is not confirmed");
      if (this.now() >= r.exclusive_until) return fail(409, "NOT_ACTIVE", "rental period is over (renewal pending)");
      const token = newSecret("at");
      const now = this.now();
      const changed = this.db
        .prepare("UPDATE access_tokens SET token_hash = ?, issued_at = ? WHERE rental_id = ? AND revoked_at IS NULL")
        .run(sha256(token), now, rentalId).changes;
      if (changed !== 1) {
        const any = this.db.prepare("SELECT 1 FROM access_tokens WHERE rental_id = ?").get(rentalId);
        if (any) return fail(409, "TOKEN_REVOKED", "access was revoked");
        this.db
          .prepare("INSERT INTO access_tokens (token_hash, rental_id, resource_id, issued_at) VALUES (?,?,?,?)")
          .run(sha256(token), rentalId, r.resource_id, now);
      }
      this.trace("token.rotated", { rentalId });
      return ok(200, { rentalId, state: "ACTIVE", exclusiveUntil: r.exclusive_until, accessToken: token, issuedAt: now });
    });
  }

  // ---------------------------------------------------------------- release
  release(rentalId: string, renterKey: string | undefined): HttpResult {
    const auth = this.authRental(rentalId, renterKey);
    if ("status" in auth && "body" in auth) return auth as HttpResult;
    return this.releaseRental(rentalId);
  }

  /** Internal (composite orchestration): release without renterKey, e.g. when backing failed. */
  releaseInternal(rentalId: string): HttpResult {
    if (!this.rentalRow(rentalId)) return fail(404, "NOT_FOUND");
    return this.releaseRental(rentalId);
  }

  private releaseRental(rentalId: string): HttpResult {
    return immediate(this.db, () => {
      const stored = this.db.prepare("SELECT result_json FROM releases WHERE rental_id = ?").get(rentalId) as Row | undefined;
      if (stored) return ok(200, { ...JSON.parse(stored.result_json), duplicateOf: rentalId });
      if (this.renewalPending(rentalId)) return fail(409, "RENEWAL_IN_PROGRESS", "a renewal payment is being settled");
      const r = this.refreshRental(this.rentalRow(rentalId) as Row);
      const now = this.now();
      let endReason: EndReason;
      let endedAt: number;
      if (r.state === "ACTIVE") {
        endReason = "released";
        endedAt = now;
        this.db
          .prepare(
            "UPDATE rentals SET state = 'ENDED', end_reason = 'released', ended_at = ?, updated_at = ? WHERE rental_id = ? AND state = 'ACTIVE'",
          )
          .run(now, now, rentalId);
        this.revokeTokens(rentalId);
        this.trace("rental.released", { rentalId });
      } else if (r.state === "ENDED") {
        endReason = r.end_reason;
        endedAt = r.ended_at;
      } else if (r.state === "SETTLING" || r.state === "UNKNOWN") {
        return fail(409, "PAYMENT_IN_PROGRESS", "the activation payment is unresolved; retry release after it is resolved");
      } else {
        return fail(409, "NOT_ACTIVE");
      }
      const result = {
        rentalId,
        state: "ENDED",
        endReason,
        endedAt,
        unusedSec: Math.max(0, (r.exclusive_until ?? endedAt) - endedAt),
        refund: { amount: "0", policy: "none" },
      };
      this.db
        .prepare("INSERT INTO releases (rental_id, result_json, created_at) VALUES (?,?,?)")
        .run(rentalId, JSON.stringify(result), now);
      return ok(200, result);
    });
  }

  // ---------------------------------------------------------------- cancel (hold only)
  /**
   * Cancel an unpaid reservation (Task 007.3): HELD → EXPIRED (endReason "cancelled"). A HELD
   * rental has no claimed payment (the claim moves it to SETTLING atomically), so nothing can
   * settle afterwards. Idempotent: an already cancelled/expired hold returns its end state.
   */
  cancel(rentalId: string, renterKey: string | undefined): HttpResult {
    const auth = this.authRental(rentalId, renterKey);
    if ("status" in auth && "body" in auth) return auth as HttpResult;
    return this.cancelHeld(rentalId);
  }

  /** Internal (composite orchestration): cancel a HELD rental without renterKey. */
  cancelHeld(rentalId: string): HttpResult {
    return immediate(this.db, () => {
      const row = this.rentalRow(rentalId);
      if (!row) return fail(404, "NOT_FOUND");
      const r = this.refreshRental(row);
      if (r.state === "HELD") {
        const now = this.now();
        this.db
          .prepare(
            "UPDATE rentals SET state = 'EXPIRED', end_reason = 'cancelled', ended_at = ?, updated_at = ? WHERE rental_id = ? AND state = 'HELD'",
          )
          .run(now, now, rentalId);
        this.trace("rental.cancelled", { rentalId });
        const c = this.rentalRow(rentalId) as Row;
        return ok(200, { rentalId, state: c.state, endReason: c.end_reason, endedAt: c.ended_at });
      }
      if (r.state === "EXPIRED")
        return ok(200, { rentalId, state: r.state, endReason: r.end_reason, endedAt: r.ended_at, duplicateOf: rentalId });
      return fail(409, "NOT_CANCELLABLE", "only an unpaid HELD reservation can be cancelled", { state: r.state });
    });
  }

  // ---------------------------------------------------------------- internal orchestration reads
  /** Internal: rental summary after lazy transitions plus its activation payment status; no auth. */
  peek(
    rentalId: string,
  ): (ReturnType<RentalService["rentalSummary"]> & { activationPayment: { txId: string; status: string } | null }) | null {
    const row = this.rentalRow(rentalId);
    if (!row) return null;
    const r = immediate(this.db, () => this.refreshRental(row));
    const p = this.db
      .prepare("SELECT tx_id, status FROM payment_events WHERE rental_id = ? AND kind = 'activation' ORDER BY created_at DESC, rowid DESC")
      .get(rentalId) as Row | undefined;
    return { ...this.rentalSummary(r), activationPayment: p ? { txId: p.tx_id, status: p.status } : null };
  }

  /** Internal: shorten a HELD rental's hold to `until` (never extends). Returns the resulting holdUntil. */
  clampHold(rentalId: string, until: number): number | null {
    return immediate(this.db, () => {
      this.db
        .prepare("UPDATE rentals SET hold_until = ?, updated_at = ? WHERE rental_id = ? AND state = 'HELD' AND hold_until > ?")
        .run(until, this.now(), rentalId, until);
      const r = this.rentalRow(rentalId);
      return r ? (r.hold_until as number) : null;
    });
  }

  // ---------------------------------------------------------------- evidence view
  get settlementMode(): SettlementMode {
    return this.cfg.settlementMode;
  }
  private get isMock() {
    return this.cfg.settlementMode === "mock";
  }
  /** A round worth recording for this mode: never in mock mode (it would be a simulated round). */
  recordableRound(round: number): number | null {
    return this.isMock ? null : round;
  }
  private explorerUrl(p: Row): string | null {
    if (this.isMock || p.evidence_source !== "chain" || !this.cfg.explorerTxUrl) return null;
    return this.cfg.explorerTxUrl(p.tx_id);
  }
  /**
   * Evidence fields of one payment, in the vocabulary of this provider's mode (Task 011.0).
   * MOCK: a mock settlement id, a simulated signing record and a simulated confirmation status;
   * never an explorer URL, a round or source "chain" (a legacy row recorded before 011.0 is shown
   * as "legacy_unlabeled", not as chain evidence).
   */
  private evidenceOf(p: Row) {
    if (this.isMock) {
      const confirmed = ["confirmed", "refund_due", "refunded"].includes(p.status);
      return {
        settledAt: p.settled_at,
        evidenceSource: p.evidence_source === "mock" || p.evidence_source === null ? p.evidence_source : "legacy_unlabeled",
        confirmedRound: null,
        facilitatorSettledAt: p.facilitator_settled_at,
        chainVerifiedAt: null,
        explorerUrl: null,
        mock: {
          settlementId: p.tx_id,
          signing: "simulated",
          confirmation: confirmed ? "simulated_confirmed" : `simulated_${p.status}`,
        },
      };
    }
    return {
      confirmedRound: p.confirmed_round,
      settledAt: p.settled_at,
      evidenceSource: p.evidence_source,
      facilitatorSettledAt: p.facilitator_settled_at,
      chainVerifiedAt: p.chain_verified_at,
      explorerUrl: this.explorerUrl(p),
    };
  }

  view(rentalId: string, renterKey: string | undefined): HttpResult {
    const auth = this.authRental(rentalId, renterKey);
    if ("status" in auth && "body" in auth) return auth as HttpResult;
    const r = immediate(this.db, () => this.refreshRental(this.rentalRow(rentalId) as Row));
    const payments = (
      this.db.prepare("SELECT * FROM payment_events WHERE rental_id = ? ORDER BY created_at, rowid").all(rentalId) as Row[]
    ).map((p) => {
      const rn = p.renewal_id ? this.renewalRow(p.renewal_id) : undefined;
      return {
        kind: p.kind,
        ...(rn ? { renewalId: rn.renewal_id, previousUntil: rn.previous_until, newUntil: rn.new_until } : {}),
        txId: p.tx_id,
        status: p.status,
        payer: p.payer,
        payTo: p.pay_to,
        asaId: p.asa_id,
        amount: p.amount,
        network: p.network,
        ...this.evidenceOf(p),
      };
    });
    return ok(200, {
      mode: modeMarker(this.cfg.settlementMode),
      ...this.rentalSummary(r),
      agentRef: r.agent_ref,
      payments,
      attestation: { source: "provider", onChain: false },
    });
  }

  // ---------------------------------------------------------------- introspection (device)
  introspect(token: unknown, resourceId: unknown): HttpResult {
    if (typeof token !== "string" || typeof resourceId !== "string") return fail(400, "BAD_REQUEST");
    return immediate(this.db, () => {
      const t = this.db.prepare("SELECT * FROM access_tokens WHERE token_hash = ?").get(sha256(token)) as Row | undefined;
      if (!t) return ok(200, { active: false, reason: "unknown_token" });
      const r = this.refreshRental(this.rentalRow(t.rental_id) as Row);
      const tk = this.db.prepare("SELECT * FROM access_tokens WHERE token_hash = ?").get(sha256(token)) as Row;
      const v = isAccessValid({ revokedAt: tk.revoked_at, resourceId: tk.resource_id }, toRental(r), resourceId, this.now());
      if (!v.ok) return ok(200, { active: false, reason: v.reason });
      return ok(200, { active: true, rentalId: r.rental_id, resourceId: r.resource_id, exclusiveUntil: r.exclusive_until });
    });
  }
}
