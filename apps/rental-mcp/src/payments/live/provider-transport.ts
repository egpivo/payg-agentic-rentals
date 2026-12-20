// HTTP ProviderTransport (Task 005.7, component 2) for the existing rental-server protocol:
//   POST {provider}/rentals/{rentalId}/activate   headers: PAYMENT-SIGNATURE, X-Renter-Key
//   GET  {provider}/rentals/{rentalId}            headers: X-Renter-Key            (status; sends no payment)
// PAYMENT-SIGNATURE is base64(JSON(x402 PaymentPayload)), i.e. @x402/core encodePaymentSignatureHeader.
//
// Identity across retries: the header for a txId is computed ONCE and cached; every later
// activate for that txId resends exactly the same header bytes. A later request for the same txId
// whose payload serializes differently is refused (thrown → the coordinator keeps it pending);
// nothing here ever rebuilds or re-signs a transaction.
//
// Response mapping (conservative; X402ProviderSubmitter maps further to confirmed/rejected/pending):
//   200 with payment.txId == txId and payment.status == "confirmed"   → settled
//   200 for another txId / 202 (SETTLING/UNKNOWN)                      → pending
//   any other HTTP status                                              → refused, definitive: false
//   timeout / network / redirect / malformed                           → pending
// A provider refusal is never "definitive": the signed bytes have been disclosed to the provider
// and could still be broadcast by anyone until lastValid, so only chain evidence (absent_final
// after lastValid, Gate A1.1) may close the payment as not executed.
import { createHash } from "node:crypto";
import type { ProviderTransport, TransportResult, X402AvmPaymentPayload } from "../provider-submitter.ts";
import { checkBaseUrl, checkTimeout, defaultFetch, type FetchLike, LiveHttpError, requestJson } from "./http.ts";

export const HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE";

/** Same encoding as @x402/core/http encodePaymentSignatureHeader. */
export const encodePaymentSignature = (p: X402AvmPaymentPayload) => Buffer.from(JSON.stringify(p), "utf8").toString("base64");

export interface HttpTransportConfig {
  timeoutMs: number;
  /** Exact provider origins this transport may talk to (from configuration). */
  allowedProviderUrls: string[];
  /** The renter credential for a rental (held by the caller; never logged). */
  renterKeyFor: (rentalId: string) => string | undefined;
  /** Receives the access token returned by a successful activation (optional). */
  onActivated?: (rentalId: string, body: unknown) => void;
  fetchImpl?: FetchLike;
}

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const RENTAL_ID = /^[A-Za-z0-9_-]{1,128}$/;

export class HttpProviderTransport implements ProviderTransport {
  private readonly timeoutMs: number;
  private readonly allowed: Set<string>;
  private readonly fetchImpl: FetchLike;
  /** txId → [payload digest, header]: the exact bytes resent on every retry. */
  private readonly sent = new Map<string, { digest: string; header: string }>();

  constructor(private readonly cfg: HttpTransportConfig) {
    this.timeoutMs = checkTimeout(cfg.timeoutMs, "provider");
    if (!Array.isArray(cfg.allowedProviderUrls) || cfg.allowedProviderUrls.length === 0) throw new Error("allowedProviderUrls is required");
    this.allowed = new Set(cfg.allowedProviderUrls.map((u) => checkBaseUrl(u, "provider")));
    this.fetchImpl = cfg.fetchImpl ?? defaultFetch;
  }

  private target(providerUrl: string, rentalId: string): { base: string; key: string } {
    const base = checkBaseUrl(providerUrl, "provider");
    if (!this.allowed.has(base)) throw new Error("provider URL is not in the configured allow-list");
    if (!RENTAL_ID.test(rentalId)) throw new Error("rentalId is malformed");
    const key = this.cfg.renterKeyFor(rentalId);
    if (!key) throw new Error("no renter credential for this rental");
    return { base, key };
  }

  /** The header for txId: computed once, then the identical string forever. */
  headerFor(txId: string, payment: X402AvmPaymentPayload): string {
    const header = encodePaymentSignature(payment);
    const digest = createHash("sha256").update(header).digest("hex");
    const prev = this.sent.get(txId);
    if (prev) {
      if (prev.digest !== digest) throw new Error("payload for this txId differs from the one already sent");
      return prev.header;
    }
    this.sent.set(txId, { digest, header });
    return header;
  }

  private settledFrom(body: any, txId: string): TransportResult | null {
    const p = body?.payment;
    if (p && typeof p === "object" && p.txId === txId && p.status === "confirmed") {
      return { kind: "settled", txId, evidence: `provider:${txId}` };
    }
    return null;
  }

  private onError(e: unknown): TransportResult {
    if (e instanceof LiveHttpError) return { kind: "pending", reason: `transport_${e.code.toLowerCase()}` };
    return { kind: "pending", reason: "transport_error" };
  }

  async activate(req: Parameters<ProviderTransport["activate"]>[0]): Promise<TransportResult> {
    const { base, key } = this.target(req.providerUrl, req.rentalId);
    if (req.payment?.payload?.paymentGroup?.length === undefined) throw new Error("payment payload is malformed");
    const header = this.headerFor(req.txId, req.payment);
    let r: Awaited<ReturnType<typeof requestJson>>;
    try {
      r = await requestJson(this.fetchImpl, `${base}/rentals/${encodeURIComponent(req.rentalId)}/activate`, this.timeoutMs, {
        method: "POST",
        headers: { [HEADER_PAYMENT_SIGNATURE]: header, "X-Renter-Key": key },
      });
    } catch (e) {
      return this.onError(e);
    }
    if (r.status === 200) {
      const s = this.settledFrom(r.body, req.txId);
      if (s) {
        this.cfg.onActivated?.(req.rentalId, r.body);
        return s;
      }
      return { kind: "pending", reason: "provider_active_other_payment" };
    }
    if (r.status === 202) return { kind: "pending", reason: "provider_settling" };
    const code = (r.body as any)?.error;
    return { kind: "refused", definitive: false, code: typeof code === "string" && CODE.test(code) ? code : `HTTP_${r.status}` };
  }

  async status(req: Parameters<ProviderTransport["status"]>[0]): Promise<TransportResult> {
    const { base, key } = this.target(req.providerUrl, req.rentalId);
    let r: Awaited<ReturnType<typeof requestJson>>;
    try {
      r = await requestJson(this.fetchImpl, `${base}/rentals/${encodeURIComponent(req.rentalId)}`, this.timeoutMs, {
        headers: { "X-Renter-Key": key },
      });
    } catch (e) {
      return this.onError(e);
    }
    if (r.status !== 200) return { kind: "pending", reason: `provider_status_${r.status}` };
    const payments = (r.body as any)?.payments;
    if (!Array.isArray(payments)) return { kind: "pending", reason: "provider_status_malformed" };
    const mine = payments.filter((p: any) => p?.txId === req.txId);
    if (mine.length === 1 && mine[0].status === "confirmed") return { kind: "settled", txId: req.txId, evidence: `provider:${req.txId}` };
    return {
      kind: "pending",
      reason: mine.length === 0 ? "provider_unknown_txid" : `provider_payment_${String(mine[0]?.status).slice(0, 32)}`,
    };
  }
}
