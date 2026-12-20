// Settlement strategies used by the Composite Provider (Task 007.3).
//
// MOCK ONLY. Task 008 (shared financial authority, exposure ledger, refund liquidity) is NOT
// implemented here. `MockComponentPayer` signs x402 payments with an in-memory, never-funded
// ed25519 key so that the component providers' unchanged x402 pipeline can be exercised against a
// MOCK facilitator. main.ts refuses to start it against a non-loopback facilitator.
import { generateKeyPairSync } from "node:crypto";
import { getTransactionId, toClientAvmSigner } from "@x402/avm";
import { ExactAvmScheme } from "@x402/avm/exact/client";
import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";

export interface PaymentIntent {
  /** PAYMENT-SIGNATURE header value; persisted before it is sent so a retry resends the SAME payment. */
  header: string;
  txId: string;
}

/** Pays a component provider's 402 (layer D, composite → component). */
export interface ComponentPayer {
  readonly mode: "mock";
  /** The address the composite declares as `payer` when it reserves a component. */
  readonly payer: string;
  /** Signs exactly the expected amount to the expected payTo; refuses anything else. */
  pay(paymentRequiredHeader: string, expected: { payTo: string; amount: string }): Promise<PaymentIntent>;
}

export class PaymentMismatchError extends Error {}

/** Mock key material: 32-byte seed + public key, base64 (algosdk layout). Never funded, never on a live network. */
export function newMockPayerKey(): string {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const d = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url");
  const x = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
  return Buffer.concat([d, x]).toString("base64");
}

export class MockComponentPayer implements ComponentPayer {
  readonly mode = "mock" as const;
  readonly payer: string;
  private readonly client: x402Client;

  constructor(keyB64: string, algodUrl: string) {
    const signer = toClientAvmSigner(keyB64);
    this.payer = signer.address;
    this.client = x402Client.fromConfig({ schemes: [{ network: "algorand:*", client: new ExactAvmScheme(signer, { algodUrl }) }] });
  }

  async pay(paymentRequiredHeader: string, expected: { payTo: string; amount: string }): Promise<PaymentIntent> {
    const pr = decodePaymentRequiredHeader(paymentRequiredHeader);
    const req = pr.accepts.find((a) => a.payTo === expected.payTo && a.amount === expected.amount);
    if (!req) throw new PaymentMismatchError("component 402 does not match the quoted payTo/amount");
    const payload = await this.client.createPaymentPayload({ ...pr, accepts: [req] });
    const inner = payload.payload as { paymentGroup: string[]; paymentIndex: number };
    const txId = getTransactionId(new Uint8Array(Buffer.from(inner.paymentGroup[inner.paymentIndex], "base64")));
    return { header: encodePaymentSignatureHeader(payload), txId };
  }
}

/** A refund built and signed but not yet sent (C3-P2-1). `payload` is opaque to the orchestrator. */
export interface RefundIntent {
  txId: string;
  payload: string;
}

export type RefundRequest = { rentalId: string; amount: string; to: string; customerPaymentTxId: string | null };

/**
 * Customer refunds (obligation `refund_customer`). A refund is only reported complete after
 * `verify` returns "confirmed" for the SAME txid that was submitted (spec §8 items 15, 17).
 *
 * Write-ahead (C3-P2-1): an implementation SHOULD provide `prepare` + `send`. The orchestrator
 * persists the prepared intent (txId + payload) BEFORE calling `send`, and after a crash resends
 * exactly that intent; it never prepares a second refund for the same rental unless the first
 * txId was superseded with owner-approved evidence. An implementation that only has the legacy
 * one-step `submit` gets a durable `submit_started` marker before the call; if the process dies
 * inside `submit` the outcome is unknown and the orchestrator never calls `submit` again for
 * that rental automatically (operator reconciliation required).
 */
export interface RefundSettlement {
  readonly mode: "manual" | "mock";
  /** Build + sign a refund WITHOUT sending it; null = cannot refund now (stays REFUND_DUE). */
  prepare?(o: RefundRequest): Promise<RefundIntent | null>;
  /** Send (or resend) exactly this intent. Must be idempotent per txId. "unknown" = maybe sent. */
  send?(intent: RefundIntent): Promise<"sent" | "unknown">;
  /** Legacy one-step submit; null = definitively not submitted (stays REFUND_DUE, obligation open). */
  submit(o: RefundRequest): Promise<{ txId: string } | null>;
  /** Evidence lookup for a submitted refund. "unknown" never closes the obligation. */
  verify(txId: string): Promise<"confirmed" | "unknown">;
}

/** Default: no automatic refunds. The obligation stays open and the liability stays visible. */
export class ManualRefundSettlement implements RefundSettlement {
  readonly mode = "manual" as const;
  async prepare() {
    return null;
  }
  async send() {
    return "unknown" as const;
  }
  async submit() {
    return null;
  }
  async verify() {
    return "unknown" as const;
  }
}
