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

export class ProtocolClient {
  constructor(
    private readonly agentRef: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly timeoutMs = 10_000,
  ) {}

  private async call(url: string, init: RequestInit = {}): Promise<Reply> {
    try {
      const res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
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
  view(base: string, rentalId: string, renterKey: string) {
    return this.call(`${base}/rentals/${encodeURIComponent(rentalId)}`, { headers: this.headers(renterKey) });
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
