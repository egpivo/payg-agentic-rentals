// Payment intent (Task 005.3): a strict, versioned, integer-only description of ONE payment,
// bound to the provider quote (x402 PAYMENT-REQUIRED requirements) and to the reservation the
// MCP made. Its SHA-256 over canonical JSON is what authorization and signing are bound to.
import { z } from "zod";
import { isValidAlgorandAddress } from "../config.ts";
import type { ReservationRecord } from "../secrets-store.ts";
import { canonicalJson, sha256Hex } from "./canonical.ts";

export const PAYMENT_INTENT_VERSION = 1 as const;
/** Positive integer in base units, canonical decimal (no sign, no leading zeros, no fraction). */
export const BaseUnits = z.string().regex(/^[1-9][0-9]{0,30}$/);
const Id = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/);
const Address = z.string().refine(isValidAlgorandAddress, "invalid Algorand address");
/** CAIP-2 Algorand network id, e.g. algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe (TestNet). */
const Network = z.string().regex(/^algorand:[A-Za-z0-9+/=]{8,64}$/);

export const PaymentIntent = z.strictObject({
  version: z.literal(PAYMENT_INTENT_VERSION),
  paymentId: Id,
  requestId: Id,
  rentalId: z.string().min(1).max(128),
  providerUrl: z.string().min(1),
  network: Network,
  payer: Address,
  recipient: Address,
  asset: z.strictObject({ asaId: z.string().regex(/^[1-9][0-9]{0,19}$/) }),
  amount: BaseUnits,
  /** Unix seconds. min(quote expiry, reservation hold deadline). */
  expiresAt: z.number().int().positive(),
  purpose: z.literal("rental_activation"),
  createdAt: z.number().int().positive(),
  /**
   * Task 005.4: the facilitator's fee payer from the quote (x402 `extra.feePayer`). When set, the
   * transaction is a sponsored group and the payer pays 0 ALGO in fees. Optional: absent from the
   * canonical JSON (and so from the hash) when not used.
   */
  feePayer: Address.optional(),
});
export type PaymentIntent = z.infer<typeof PaymentIntent>;

/** The provider's quote for this payment, taken from its x402 PAYMENT-REQUIRED requirements. */
export const PaymentQuote = z.strictObject({
  providerUrl: z.string(),
  rentalId: z.string(),
  network: z.string(),
  payTo: z.string(),
  asaId: z.string(),
  amount: z.string(),
  /** Unix seconds after which the quote must not be paid. */
  expiresAt: z.number().int(),
  /** x402 `extra.feePayer`, if the facilitator sponsors fees. */
  feePayer: z.string().optional(),
});
export type PaymentQuote = z.infer<typeof PaymentQuote>;

export type IntentErrorCode =
  | "INTENT_INVALID"
  | "INTENT_PROVIDER_MISMATCH"
  | "INTENT_NETWORK_MISMATCH"
  | "INTENT_PAYER_MISMATCH"
  | "INTENT_RECIPIENT_MISMATCH"
  | "INTENT_ASSET_MISMATCH"
  | "INTENT_AMOUNT_MISMATCH"
  | "INTENT_RENTAL_MISMATCH"
  | "INTENT_EXPIRED"
  | "INTENT_ALTERED";

export class IntentError extends Error {
  constructor(
    readonly code: IntentErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const intentHash = (i: PaymentIntent) => sha256Hex(canonicalJson(i));

/** Schema + expiry check. Throws IntentError. */
export function validateIntent(raw: unknown, nowSec: number): PaymentIntent {
  const r = PaymentIntent.safeParse(raw);
  if (!r.success) throw new IntentError("INTENT_INVALID", "payment intent failed validation");
  if (!(nowSec < r.data.expiresAt)) throw new IntentError("INTENT_EXPIRED", "payment intent has expired");
  return r.data;
}

/**
 * Build an intent from a reservation this MCP holds and the provider's quote for it. Every field
 * the quote carries must equal what was reserved; the quote can never change the recipient,
 * asset, amount, network or provider.
 */
export function buildIntent(args: {
  paymentId: string;
  reservation: ReservationRecord;
  quote: PaymentQuote;
  expectedNetwork: string;
  nowSec: number;
}): PaymentIntent {
  const { reservation: rec, nowSec } = args;
  const q = PaymentQuote.parse(args.quote);
  const res = rec.result;
  if (rec.status !== "reserved" || !res) throw new IntentError("INTENT_INVALID", "reservation is not confirmed");
  if (q.providerUrl !== rec.providerUrl) throw new IntentError("INTENT_PROVIDER_MISMATCH", "quote comes from another provider");
  if (q.rentalId !== res.rentalId) throw new IntentError("INTENT_RENTAL_MISMATCH", "quote is for another rental");
  if (q.network !== args.expectedNetwork || res.asset.network !== args.expectedNetwork) {
    throw new IntentError("INTENT_NETWORK_MISMATCH", "quote or reservation is for another network");
  }
  if (q.payTo !== res.payTo) throw new IntentError("INTENT_RECIPIENT_MISMATCH", "quote recipient differs from the reservation");
  if (q.asaId !== res.asset.asaId) throw new IntentError("INTENT_ASSET_MISMATCH", "quote asset differs from the reservation");
  if (q.amount !== res.amount) throw new IntentError("INTENT_AMOUNT_MISMATCH", "quote amount differs from the reservation");
  const expiresAt = Math.min(q.expiresAt, res.holdUntil);
  return validateIntent(
    {
      version: PAYMENT_INTENT_VERSION,
      paymentId: args.paymentId,
      requestId: rec.requestId,
      rentalId: res.rentalId,
      providerUrl: rec.providerUrl,
      network: q.network,
      payer: rec.request.payer,
      recipient: res.payTo,
      asset: { asaId: res.asset.asaId },
      amount: res.amount,
      expiresAt,
      purpose: "rental_activation",
      createdAt: nowSec,
      ...(q.feePayer ? { feePayer: q.feePayer } : {}),
    },
    nowSec,
  );
}

/** Check that an intent is the one the caller expects (provider/network/payer binding). */
export function assertBinding(i: PaymentIntent, b: { providerUrl: string; network: string; payer: string }) {
  if (i.providerUrl !== b.providerUrl) throw new IntentError("INTENT_PROVIDER_MISMATCH", "intent is for another provider");
  if (i.network !== b.network) throw new IntentError("INTENT_NETWORK_MISMATCH", "intent is for another network");
  if (i.payer !== b.payer) throw new IntentError("INTENT_PAYER_MISMATCH", "intent payer is not this wallet");
  if (i.feePayer !== undefined && i.feePayer === i.payer) {
    throw new IntentError("INTENT_INVALID", "the payer cannot be its own fee payer");
  }
}
