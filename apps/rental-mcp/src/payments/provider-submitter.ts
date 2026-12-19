// Provider submission adapter (Task 005.5, module 4). Implements PaymentSubmitter by delivering the
// x402 "exact" AVM payment payload (Phase 0 group shape: [fee payer pay txn UNSIGNED, payer axfer
// SIGNED], paymentIndex 1) to the provider through an injected ProviderTransport. The real HTTP
// transport (`POST /rentals/{id}/activate` with PAYMENT-SIGNATURE) is NOT implemented here: only
// the interface and a test mock exist, and nothing in this module talks to a network.
//
// Before EVERY delivery (submit; lookup sends no payment), independently of the coordinator:
//   1. persisted: the journal holds this paymentId with state `submitted` (the coordinator marks
//      the attempt durably first) and a stored signature whose txId, signed bytes and paymentGroup
//      are exactly the request's: nothing is sent that is not already on disk;
//   2. verified: the signed payment is checked against the journaled authorized plan
//      (checkSignedPayment: byte identity + Ed25519 signature by the payer + txId), the group is
//      exactly submissionGroup(plan, signed), and the request's intent hashes to the journaled one.
// A failed check throws SubmissionRefused before the transport is called. The coordinator turns any
// throw into a pending/unknown outcome: the state and the signed bytes are kept, nothing is re-signed.
//
// Transport results map conservatively: only a settled answer for the SAME txId is `confirmed`;
// only an explicit, definitive provider refusal is `rejected`; everything else is `pending`.
import { checkSignedPayment, submissionGroup } from "./algorand.ts";
import { intentHash, type PaymentIntent } from "./intent.ts";
import type { PaymentJournal } from "./journal.ts";
import { TESTNET_CAIP2 } from "./keystore.ts";
import type { PaymentSubmitter, SubmitRequest, SubmitResult } from "./submitter.ts";

/** x402 v2 PaymentPayload for the AVM "exact" scheme (shape of @x402/avm ExactAvmPayloadV2). */
export interface X402AvmPaymentPayload {
  x402Version: 2;
  accepted: { scheme: "exact"; network: string; asset: string; amount: string; payTo: string };
  payload: { paymentGroup: string[]; paymentIndex: number };
}

export type TransportResult =
  | { kind: "settled"; txId: string; evidence: string }
  /** definitive: the provider guarantees this payment can never execute (e.g. facilitator verify failed before broadcast). */
  | { kind: "refused"; definitive: boolean; code: string }
  | { kind: "pending"; reason: string };

export interface ProviderTransport {
  /** Deliver the payment (idempotent by txId on the provider side). */
  activate(req: {
    providerUrl: string;
    rentalId: string;
    paymentId: string;
    txId: string;
    payment: X402AvmPaymentPayload;
  }): Promise<TransportResult>;
  /** Ask about an earlier delivery by txId (no new submission). */
  status(req: { providerUrl: string; rentalId: string; paymentId: string; txId: string }): Promise<TransportResult>;
}

export class SubmissionRefused extends Error {
  override readonly name = "SubmissionRefused";
}

export function x402PaymentPayload(intent: PaymentIntent, paymentGroupB64: string[], paymentIndex: number): X402AvmPaymentPayload {
  return {
    x402Version: 2,
    accepted: { scheme: "exact", network: intent.network, asset: intent.asset.asaId, amount: intent.amount, payTo: intent.recipient },
    payload: { paymentGroup: [...paymentGroupB64], paymentIndex },
  };
}

export class X402ProviderSubmitter implements PaymentSubmitter {
  constructor(
    private readonly journal: PaymentJournal,
    private readonly transport: ProviderTransport,
  ) {}

  /** Checks 1 and 2 above. Throws SubmissionRefused. */
  async preflight(req: SubmitRequest): Promise<void> {
    const d = await this.journal.read();
    const rec = d.payments.find((p) => p.paymentId === req.paymentId);
    if (!rec) throw new SubmissionRefused("payment is not in the journal");
    if (rec.state !== "submitted") throw new SubmissionRefused("submission attempt was not durably recorded first");
    const s = rec.signature;
    if (!s || !rec.transaction) throw new SubmissionRefused("signed bytes are not persisted");
    if (s.txId !== req.txId || s.signedTxnB64 !== req.signedTxnB64)
      throw new SubmissionRefused("request differs from the persisted signature");
    if (
      s.paymentIndex !== req.paymentIndex ||
      s.paymentGroupB64.length !== req.paymentGroupB64.length ||
      s.paymentGroupB64.some((g, k) => g !== req.paymentGroupB64[k])
    ) {
      throw new SubmissionRefused("request group differs from the persisted group");
    }
    if (req.intent.network !== TESTNET_CAIP2) throw new SubmissionRefused("only Algorand TestNet is supported");
    if (intentHash(req.intent) !== rec.intentHash) throw new SubmissionRefused("intent differs from the journaled intent");
    try {
      checkSignedPayment(rec.transaction, req.signedTxnB64, req.txId);
    } catch {
      throw new SubmissionRefused("signed payment failed verification");
    }
    const expected = submissionGroup(rec.transaction, req.signedTxnB64);
    if (
      rec.transaction.paymentIndex !== req.paymentIndex ||
      expected.length !== req.paymentGroupB64.length ||
      expected.some((g, k) => g !== req.paymentGroupB64[k])
    ) {
      throw new SubmissionRefused("payment group is not the authorized group");
    }
  }

  private map(req: SubmitRequest, r: TransportResult): SubmitResult {
    if (r?.kind === "settled")
      return r.txId === req.txId ? { kind: "confirmed", evidence: r.evidence } : { kind: "pending", reason: "settled_txid_mismatch" };
    if (r?.kind === "refused")
      return r.definitive ? { kind: "rejected", code: r.code } : { kind: "pending", reason: "provider_refused_not_definitive" };
    return { kind: "pending", reason: r?.kind === "pending" ? r.reason : "invalid_transport_result" };
  }

  async submit(req: SubmitRequest): Promise<SubmitResult> {
    await this.preflight(req);
    const r = await this.transport.activate({
      providerUrl: req.intent.providerUrl,
      rentalId: req.intent.rentalId,
      paymentId: req.paymentId,
      txId: req.txId,
      payment: x402PaymentPayload(req.intent, req.paymentGroupB64, req.paymentIndex),
    });
    return this.map(req, r);
  }

  async lookup(req: SubmitRequest): Promise<SubmitResult> {
    const r = await this.transport.status({
      providerUrl: req.intent.providerUrl,
      rentalId: req.intent.rentalId,
      paymentId: req.paymentId,
      txId: req.txId,
    });
    return this.map(req, r);
  }
}
