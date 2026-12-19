// Submission boundary (Task 005.3). In the accepted architecture the production submitter
// delivers the signed axfer to the provider (`POST /rentals/{id}/activate` with
// PAYMENT-SIGNATURE). The provider's claim is keyed by txid, so resubmitting the same bytes is
// idempotent, and the provider settles via its facilitator (Phase 1). That adapter is NOT part of
// this task; only the interface and a test mock exist here. Nothing here talks to a network.
import type { PaymentIntent } from "./intent.ts";

export interface SubmitRequest {
  paymentId: string;
  txId: string;
  signedTxnB64: string;
  intent: PaymentIntent;
  /** x402 paymentGroup (base64): the fee payer txn(s) unsigned + the signed payment (Task 005.4). */
  paymentGroupB64: string[];
  paymentIndex: number;
}

/** `rejected` must only be returned when it is certain the transaction can never execute. */
export type SubmitResult =
  { kind: "confirmed"; evidence: string } | { kind: "rejected"; code: string } | { kind: "pending"; reason: string };

export interface PaymentSubmitter {
  /** Idempotent by txId: submitting the same signed bytes again must not create a new payment. */
  submit(req: SubmitRequest): Promise<SubmitResult>;
  /** Look up the outcome of an earlier submission by txId (no new submission). */
  lookup(req: SubmitRequest): Promise<SubmitResult>;
}
