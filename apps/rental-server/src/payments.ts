// Manual x402 facilitator settlement (P25). The provider does NOT use @x402/hono middleware.
// Uses the @x402/core HTTP helpers verified in the Phase 0 spike:
//   x402ResourceServer.buildPaymentRequirements / createPaymentRequiredResponse / findMatchingRequirements
//   encodePaymentRequiredHeader / decodePaymentSignatureHeader / encodePaymentResponseHeader
import { ALGORAND_TESTNET_GENESIS_HASH, decodeSignedTransaction, getTransactionId, hasSignature, isExactAvmPayload } from "@x402/avm";
import { ExactAvmScheme } from "@x402/avm/exact/server";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { type FacilitatorClient, x402ResourceServer } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SettleResponse } from "@x402/core/types";

export const HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE";

export interface PaymentConfig {
  network: `${string}:${string}`;
  asaId: string;
  payTo: string;
  maxTimeoutSeconds: number;
}

/** Facts derived from the signed payment transaction itself (never from the HTTP body). */
export interface InspectedPayment {
  txId: string;
  sender: string;
  receiver: string;
  asaId: string;
  amount: bigint;
  firstValid: number;
  lastValid: number;
}

export type InspectResult = { ok: true; payment: InspectedPayment } | { ok: false; code: string };

export type SettleOutcome =
  | { outcome: "confirmed"; response: SettleResponse }
  /** Anything else: rejected, timed out, transport error, mismatched txid. Never proof of absence. */
  | { outcome: "unresolved"; reason: string };

const b64ToBytes = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const genesisB64 = (g: Uint8Array | undefined) => (g ? Buffer.from(g).toString("base64") : "");

export class PaymentGateway {
  private readonly server: x402ResourceServer;
  private ready: Promise<void> | null = null;

  constructor(
    private readonly facilitator: FacilitatorClient,
    readonly cfg: PaymentConfig,
  ) {
    this.server = new x402ResourceServer(facilitator).register(cfg.network, new ExactAvmScheme());
  }

  private init() {
    if (!this.ready) {
      this.ready = this.server.initialize().catch((e) => {
        this.ready = null; // allow a later retry of /supported
        throw e;
      });
    }
    return this.ready;
  }

  /** Requirements for exactly `amount` base units of the configured ASA to payTo. */
  async requirements(amount: string): Promise<PaymentRequirements[]> {
    await this.init();
    return this.server.buildPaymentRequirements({
      scheme: "exact",
      network: this.cfg.network,
      payTo: this.cfg.payTo,
      price: { asset: this.cfg.asaId, amount },
      maxTimeoutSeconds: this.cfg.maxTimeoutSeconds,
    });
  }

  async paymentRequiredHeader(reqs: PaymentRequirements[], url: string, description: string, error?: string) {
    const body = await this.server.createPaymentRequiredResponse(reqs, { url, description, mimeType: "application/json" }, error);
    return encodePaymentRequiredHeader(body);
  }

  decode(header: string): PaymentPayload | null {
    try {
      return decodePaymentSignatureHeader(header);
    } catch {
      return null;
    }
  }

  match(reqs: PaymentRequirements[], payload: PaymentPayload): PaymentRequirements | null {
    if (payload.x402Version !== 2) return null;
    return this.server.findMatchingRequirements(reqs, payload) ?? null;
  }

  /**
   * Provider-side validation of the signed transaction (step 3/5 inputs). Checks network,
   * asset, receiver, exact amount, signature presence and derives the txid from the bytes.
   * The payer check (sender == declared payer) is done by the caller.
   */
  inspect(payload: PaymentPayload, req: PaymentRequirements, expectedAmount: bigint): InspectResult {
    if (req.network !== this.cfg.network || payload.accepted?.network !== this.cfg.network) {
      return { ok: false, code: "INVALID_NETWORK" };
    }
    const inner = payload.payload;
    if (!isExactAvmPayload(inner)) return { ok: false, code: "INVALID_PAYLOAD" };
    const { paymentGroup, paymentIndex } = inner;
    if (!Number.isInteger(paymentIndex) || paymentIndex < 0 || paymentIndex >= paymentGroup.length) {
      return { ok: false, code: "INVALID_PAYLOAD" };
    }
    let txId: string;
    let stx: ReturnType<typeof decodeSignedTransaction>;
    try {
      const bytes = b64ToBytes(paymentGroup[paymentIndex]);
      if (!hasSignature(bytes)) return { ok: false, code: "UNSIGNED_PAYMENT" };
      stx = decodeSignedTransaction(paymentGroup[paymentIndex]);
      txId = getTransactionId(bytes);
    } catch {
      return { ok: false, code: "INVALID_PAYLOAD" };
    }
    const txn = stx.txn;
    if (genesisB64(txn.genesisHash) !== ALGORAND_TESTNET_GENESIS_HASH) {
      return { ok: false, code: "INVALID_NETWORK" };
    }
    const at = txn.assetTransfer;
    if (txn.type !== "axfer" || !at) return { ok: false, code: "INVALID_PAYLOAD" };
    if (at.assetSender || at.closeRemainderTo || txn.rekeyTo) return { ok: false, code: "INVALID_PAYLOAD" };
    if (at.assetId.toString() !== this.cfg.asaId || req.asset !== this.cfg.asaId) {
      return { ok: false, code: "WRONG_ASSET" };
    }
    if (at.receiver.toString() !== this.cfg.payTo || req.payTo !== this.cfg.payTo) {
      return { ok: false, code: "WRONG_RECEIVER" };
    }
    if (at.amount !== expectedAmount || BigInt(req.amount) !== expectedAmount) {
      return { ok: false, code: "WRONG_AMOUNT" };
    }
    return {
      ok: true,
      payment: {
        txId,
        sender: txn.sender.toString(),
        receiver: at.receiver.toString(),
        asaId: at.assetId.toString(),
        amount: at.amount,
        firstValid: Number(txn.firstValid),
        lastValid: Number(txn.lastValid),
      },
    };
  }

  async verify(payload: PaymentPayload, req: PaymentRequirements): Promise<{ ok: boolean; reason?: string }> {
    try {
      const v = await this.facilitator.verify(payload, req);
      return v.isValid ? { ok: true } : { ok: false, reason: v.invalidReason ?? "invalid" };
    } catch (e) {
      return { ok: false, reason: `verify_error:${(e as Error).message}`.slice(0, 200) };
    }
  }

  /** Called only by the request that won the txid claim. Never retried. */
  async settle(payload: PaymentPayload, req: PaymentRequirements, claimedTxId: string): Promise<SettleOutcome> {
    let res: SettleResponse;
    try {
      res = await this.facilitator.settle(payload, req);
    } catch (e) {
      return { outcome: "unresolved", reason: `settle_error:${(e as Error).message}`.slice(0, 200) };
    }
    if (!res.success) return { outcome: "unresolved", reason: `settle_rejected:${res.errorReason ?? "unknown"}` };
    if (res.transaction !== claimedTxId) {
      return { outcome: "unresolved", reason: "settle_txid_mismatch" };
    }
    return { outcome: "confirmed", response: res };
  }

  /** txid derived from a base64 signed transaction. */
  txIdOf(signedTxnB64: string): string {
    return getTransactionId(b64ToBytes(signedTxnB64));
  }

  paymentResponseHeader(res: SettleResponse) {
    return encodePaymentResponseHeader(res);
  }
}
