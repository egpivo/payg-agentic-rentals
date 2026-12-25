// Rental domain: entities, state predicates and pure rules.
// Source of truth: docs/architecture/rental-domain-model.md. No I/O here.

export const ALGORAND_TESTNET = "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe" as const;
export const USDC_TESTNET_ASA = "10458941" as const;

export type RentalState = "HELD" | "SETTLING" | "UNKNOWN" | "ACTIVE" | "ENDED" | "EXPIRED";
export type EndReason = "expired" | "released" | "hold_expired" | "cancelled";
export type RenewalState = "QUOTED" | "SETTLING" | "UNKNOWN" | "APPLIED" | "EXPIRED" | "REFUND_DUE";
export type PaymentStatus = "settling" | "unknown" | "confirmed" | "failed" | "refund_due" | "refunded";
export type PaymentKind = "activation" | "renewal";

export interface PriceTier {
  durationSec: number;
  /** USDC base units (6 decimals), decimal string. Never a float. */
  amount: string;
}

export interface Resource {
  resourceId: string;
  type: string;
  title: string;
  exclusive: boolean;
  available: boolean;
  pricing: PriceTier[];
  asset: { network: string; asaId: string; decimals: number };
  payTo: string;
  holdSec: number;
  refundPolicy: "none";
  operations: string[];
  /**
   * Explicit provider permission to compose/resell/proxy this resource (composition spec §8 item c).
   * Absent = false. Holding an ordinary rental never implies it.
   */
  resaleAllowed?: boolean;
}

export interface Rental {
  rentalId: string;
  resourceId: string;
  agentRef: string;
  payer: string;
  durationSec: number;
  amount: string;
  state: RentalState;
  holdUntil: number;
  activatedAt: number | null;
  exclusiveUntil: number | null;
  endedAt: number | null;
  endReason: EndReason | null;
  createdAt: number;
}

export interface Renewal {
  renewalId: string;
  rentalId: string;
  durationSec: number;
  amount: string;
  quoteUntil: number;
  state: RenewalState;
  paymentTxId: string | null;
  previousUntil: number | null;
  newUntil: number | null;
  createdAt: number;
}

export interface PaymentEvent {
  paymentId: string;
  txId: string;
  rentalId: string;
  renewalId: string | null;
  kind: PaymentKind;
  payer: string;
  payTo: string;
  asaId: string;
  amount: string;
  network: string;
  firstValid: number;
  lastValid: number;
  status: PaymentStatus;
  settledAt: number | null;
  confirmedRound: number | null;
  evidenceSource: "facilitator" | "chain" | "mock" | null;
  failureReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export class DomainError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

/** Ported from PAYG AccessLib.computeExpiry: extend from the later of current expiry and now. */
export function computeExpiry(current: number | null, now: number, durationSec: number): number {
  if (!Number.isInteger(durationSec) || durationSec <= 0) {
    throw new DomainError("INVALID_DURATION", "duration must be a positive integer");
  }
  const base = current !== null && current > now ? current : now;
  return base + durationSec;
}

/** Price lookup. Exclusive resources never accept duration 0. Returns integer base units. */
export function priceFor(resource: Resource, durationSec: number): bigint {
  if (!Number.isInteger(durationSec) || durationSec <= 0) {
    throw new DomainError("INVALID_DURATION", "duration must be a positive integer");
  }
  const tier = resource.pricing.find((p) => p.durationSec === durationSec);
  if (!tier) throw new DomainError("INVALID_DURATION", "duration not offered");
  const amount = BigInt(tier.amount);
  if (amount <= 0n) throw new DomainError("INVALID_PRICE");
  return amount;
}

export const OCCUPYING_STATES: readonly RentalState[] = ["HELD", "SETTLING", "UNKNOWN", "ACTIVE"];
export const UNRESOLVED_PAYMENT: readonly PaymentStatus[] = ["settling", "unknown"];

/** Occupancy with lazy time checks (HELD before holdUntil, ACTIVE before exclusiveUntil). */
/**
 * `renewalPending`: a renewal payment of this rental is SETTLING/UNKNOWN (Task 004.2). Until it is
 * resolved, an ACTIVE rental keeps occupying its resource even past exclusiveUntil: the payment may
 * have been confirmed on-chain before the expiry. Device access is NOT extended (see isAccessValid).
 */
export function isOccupying(r: Pick<Rental, "state" | "holdUntil" | "exclusiveUntil">, now: number, renewalPending = false) {
  switch (r.state) {
    case "HELD":
      return now < r.holdUntil;
    case "SETTLING":
    case "UNKNOWN":
      return true;
    case "ACTIVE":
      return renewalPending || (r.exclusiveUntil !== null && now < r.exclusiveUntil);
    default:
      return false;
  }
}

/** Lazy transition for time-based ends. Returns null if nothing changes. */
export function lazyTransition(
  r: Pick<Rental, "state" | "holdUntil" | "exclusiveUntil">,
  now: number,
  renewalPending = false,
): { state: RentalState; endReason: EndReason } | null {
  if (r.state === "HELD" && now >= r.holdUntil) return { state: "EXPIRED", endReason: "hold_expired" };
  // An unresolved renewal defers the permanent end; it does not extend access.
  if (r.state === "ACTIVE" && !renewalPending && r.exclusiveUntil !== null && now >= r.exclusiveUntil) {
    return { state: "ENDED", endReason: "expired" };
  }
  return null;
}

/** Access validity: not revoked, rental ACTIVE, strictly before exclusiveUntil (strict `<`). */
export function isAccessValid(
  token: { revokedAt: number | null; resourceId: string },
  rental: Pick<Rental, "state" | "exclusiveUntil" | "resourceId">,
  resourceId: string,
  now: number,
): { ok: true } | { ok: false; reason: string } {
  if (token.revokedAt !== null) return { ok: false, reason: "revoked" };
  if (rental.state !== "ACTIVE") return { ok: false, reason: "not_active" };
  if (rental.exclusiveUntil === null || !(now < rental.exclusiveUntil)) {
    return { ok: false, reason: "expired" };
  }
  if (rental.resourceId !== resourceId || token.resourceId !== resourceId) {
    return { ok: false, reason: "wrong_resource" };
  }
  return { ok: true };
}

/** Activation decision once settlement is confirmed at settledAt. */
export function decideActivation(
  r: Pick<Rental, "holdUntil" | "durationSec">,
  settledAt: number,
): { outcome: "activate"; exclusiveUntil: number } | { outcome: "refund_due" } {
  // Strict expiry, consistent with lazyTransition (HELD ends at now >= holdUntil).
  if (settledAt >= r.holdUntil) return { outcome: "refund_due" };
  return { outcome: "activate", exclusiveUntil: computeExpiry(null, settledAt, r.durationSec) };
}

/** Renewal decision once settlement is confirmed at settledAt. Never shortens paid time. */
export function decideRenewal(
  rental: Pick<Rental, "state" | "exclusiveUntil">,
  renewal: Pick<Renewal, "durationSec">,
  settledAt: number,
): { outcome: "apply"; previousUntil: number; newUntil: number } | { outcome: "refund_due" } {
  if (rental.state !== "ACTIVE" || rental.exclusiveUntil === null || !(settledAt < rental.exclusiveUntil)) {
    return { outcome: "refund_due" };
  }
  const newUntil = computeExpiry(rental.exclusiveUntil, settledAt, renewal.durationSec);
  return { outcome: "apply", previousUntil: rental.exclusiveUntil, newUntil };
}

/**
 * A pending transaction is definitively absent only when its lastValid round has passed
 * (on both the node and the indexer we read from) and a lookup confirms it is absent.
 */
export function isDefinitivelyAbsent(args: {
  lastValid: number;
  lookup: "found" | "not_found" | "error";
  nodeRound: number | null;
  indexerRound: number | null;
}): boolean {
  if (args.lookup !== "not_found") return false;
  if (args.nodeRound === null || args.indexerRound === null) return false;
  return args.nodeRound > args.lastValid && args.indexerRound > args.lastValid;
}

export * from "./composition.ts";
export * from "./gate-e1.ts";
export * from "./read-model.ts";
