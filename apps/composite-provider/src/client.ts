// HTTP client for the ORDINARY rental protocol, used by the Composite Provider in its renter role.
// The same client talks to a primitive provider or to another Composite Provider: nothing here
// distinguishes them. Transport failures are surfaced as `{ status: 0 }` (outcome unknown), never
// as a definitive refusal. Secrets (renterKey, tokens, payment headers) are never logged.

export interface Reply {
  /** 0 = transport failure: the request may or may not have been processed. */
  status: number;
  body: any;
  headers: Headers | null;
}

export type FetchLike = typeof fetch;

/**
 * Outcome classification (C3-P2-4). Only two non-success classes exist:
 *  - "definitive_rejection": the provider contract PROVES nothing happened — an explicit typed
 *    rejection (4xx with a string `error` code) received while NO payment had been signed for
 *    the request.
 *  - "unknown": everything else that is not a success — transport failure / lost response
 *    (status 0), any 5xx, an untyped 4xx, and ANY non-success once a payment was signed or sent.
 *    Unknown is never failure: the caller keeps the component unresolved, keeps its obligations
 *    and reconciles later by re-observing the rental (original txId, never a new signature).
 */
export type Outcome = "success" | "definitive_rejection" | "unknown";

export function classifyOutcome(r: Reply, opts: { success: readonly number[]; paymentSigned: boolean }): Outcome {
  if (opts.success.includes(r.status)) return "success";
  if (opts.paymentSigned) return "unknown";
  if (r.status >= 400 && r.status < 500 && typeof r.body?.error === "string" && r.body.error !== "TRANSPORT") return "definitive_rejection";
  return "unknown";
}

export class ProtocolClient {
  constructor(
    private readonly agentRef: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly timeoutMs = 10_000,
  ) {}

  private async call(url: string, init: RequestInit = {}, timeoutMs = this.timeoutMs): Promise<Reply> {
    try {
      const res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {}
      return { status: res.status, body, headers: res.headers };
    } catch (e) {
      return { status: 0, body: { error: "TRANSPORT", message: (e as Error).message.slice(0, 200) }, headers: null };
    }
  }

  private headers(renterKey?: string, extra: Record<string, string> = {}) {
    return {
      "content-type": "application/json",
      "X-Agent-Ref": this.agentRef,
      ...(renterKey ? { "X-Renter-Key": renterKey } : {}),
      ...extra,
    };
  }

  getResource(base: string, resourceId: string) {
    return this.call(`${base}/resources/${encodeURIComponent(resourceId)}`);
  }
  getManifest(base: string, resourceId: string) {
    return this.call(`${base}/resources/${encodeURIComponent(resourceId)}/manifest`);
  }
  reserve(base: string, renterKey: string, body: { resourceId: string; durationSec: number; payer: string; idempotencyKey: string }) {
    return this.call(`${base}/rentals`, { method: "POST", headers: this.headers(renterKey), body: JSON.stringify(body) });
  }
  activate(base: string, rentalId: string, renterKey: string, paymentSignature?: string) {
    return this.call(`${base}/rentals/${encodeURIComponent(rentalId)}/activate`, {
      method: "POST",
      headers: this.headers(renterKey, paymentSignature ? { "PAYMENT-SIGNATURE": paymentSignature } : {}),
    });
  }
  view(base: string, rentalId: string, renterKey: string, timeoutMs?: number) {
    return this.call(`${base}/rentals/${encodeURIComponent(rentalId)}`, { headers: this.headers(renterKey) }, timeoutMs);
  }
  /** Task 011 Phase 1A: read-only composition view of a composite component (own renterKey). */
  composition(base: string, rentalId: string, renterKey: string, limits: { depth: number; budgetMs: number }, timeoutMs?: number) {
    return this.call(
      `${base}/rentals/${encodeURIComponent(rentalId)}/composition`,
      {
        headers: this.headers(renterKey, {
          "X-PAYG-Composition-Depth": String(limits.depth),
          "X-PAYG-Composition-Budget-Ms": String(Math.max(0, Math.floor(limits.budgetMs))),
        }),
      },
      timeoutMs,
    );
  }
  /** Token recovery (same protocol for a primitive or a composite component). Never pays or signs. */
  rotateAccessToken(base: string, rentalId: string, renterKey: string) {
    return this.call(`${base}/rentals/${encodeURIComponent(rentalId)}/access-token/rotate`, {
      method: "POST",
      headers: this.headers(renterKey),
    });
  }
  release(base: string, rentalId: string, renterKey: string) {
    return this.call(`${base}/rentals/${encodeURIComponent(rentalId)}/release`, { method: "POST", headers: this.headers(renterKey) });
  }
  cancel(base: string, rentalId: string, renterKey: string) {
    return this.call(`${base}/rentals/${encodeURIComponent(rentalId)}/cancel`, { method: "POST", headers: this.headers(renterKey) });
  }
  operate(accessUrl: string, resourceId: string, token: string, operation: string) {
    return this.call(`${accessUrl}/device/${encodeURIComponent(resourceId)}/operations`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ operation }),
    });
  }
}
