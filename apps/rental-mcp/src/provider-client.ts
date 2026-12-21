// Typed HTTP client for the rental provider API (docs/architecture/agent-provider-interaction.md §1).
// - every request has a timeout
// - redirects are never followed (credentials must not be forwarded to another origin)
// - responses are validated; anything unexpected is an error
// - errors are sanitized: a stable code, a short message, retryable; no headers, no raw bodies
import { CompositionResponse } from "@payg/rental-domain";
import { z } from "zod";

const Asset = z.object({ network: z.string(), asaId: z.string(), decimals: z.number().int() });
export const Resource = z.object({
  resourceId: z.string(),
  type: z.string(),
  title: z.string(),
  exclusive: z.boolean(),
  available: z.boolean(),
  occupiedUntil: z.number().int().nullable().optional(),
  pricing: z.array(z.object({ durationSec: z.number().int().positive(), amount: z.string().regex(/^\d+$/) })),
  asset: Asset,
  payTo: z.string(),
  holdSec: z.number().int(),
  refundPolicy: z.string(),
  operations: z.array(z.string()),
});
export type Resource = z.infer<typeof Resource>;

export const ReserveResult = z.object({
  rentalId: z.string().min(1).max(128),
  state: z.string(),
  amount: z.string().regex(/^\d+$/),
  payTo: z.string(),
  asset: Asset,
  holdUntil: z.number().int(),
  duplicateOf: z.string().optional(),
});
export type ReserveResult = z.infer<typeof ReserveResult>;

const Payment = z.object({
  kind: z.string(),
  txId: z.string(),
  status: z.string(),
  payer: z.string(),
  payTo: z.string(),
  asaId: z.string(),
  amount: z.string(),
  network: z.string(),
  confirmedRound: z.number().int().nullable(),
  settledAt: z.number().int().nullable(),
  evidenceSource: z.string().nullable(),
  // Task 011.0: null in mock mode (a mock settlement has no explorer page).
  explorerUrl: z.string().nullable(),
  /** Task 011.0: mock evidence vocabulary (mock settlement id, simulated signing / confirmation). */
  mock: z.object({ settlementId: z.string(), signing: z.string(), confirmation: z.string() }).optional(),
  renewalId: z.string().optional(),
  previousUntil: z.number().int().nullable().optional(),
  newUntil: z.number().int().nullable().optional(),
});
export const RentalView = z.object({
  /** Task 011.0: the provider's mode marker (MOCK / TESTNET / MAINNET). */
  mode: z.string().optional(),
  rentalId: z.string(),
  resourceId: z.string(),
  state: z.string(),
  payer: z.string(),
  amount: z.string(),
  holdUntil: z.number().int(),
  activatedAt: z.number().int().nullable(),
  exclusiveUntil: z.number().int().nullable(),
  endedAt: z.number().int().nullable(),
  endReason: z.string().nullable(),
  payments: z.array(Payment),
  attestation: z.object({ source: z.string(), onChain: z.boolean() }),
});
export type RentalView = z.infer<typeof RentalView>;

/**
 * Task 011 Phase 1A (read tools only): the same view plus the fields a composite adds, used to
 * classify a rental (refund states are reported as `error` codes) and to decide whether a
 * composition can be read. get_rental keeps using RentalView unchanged.
 */
export const RentalStatusView = RentalView.extend({
  state: z.string().optional(),
  error: z.string().max(64).optional(),
  composite: z
    .object({
      state: z.string().max(32),
      refund: z.object({ status: z.enum(["none", "owed", "submitted", "refunded"]) }).optional(),
    })
    .optional(),
});
export type RentalStatusView = z.infer<typeof RentalStatusView>;

export type ProviderErrorKind = "http" | "network" | "timeout" | "redirect" | "invalid_response";

export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    /** Provider error code (e.g. OCCUPIED) or a local one (UPSTREAM_TIMEOUT…). */
    readonly code: string,
    message: string,
    readonly status: number | null,
    readonly retryable: boolean,
    /** true only for a JSON error body in the provider's own `{error: CODE}` shape. Intermediaries
     *  (proxies, load balancers) usually answer otherwise; such answers are never definitive. */
    readonly providerShaped = false,
  ) {
    super(message);
  }
}

const ErrorBody = z.object({ error: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/), message: z.string().optional() });

export class ProviderClient {
  constructor(
    /** Normalized provider URL; credentials are only ever sent here. */
    readonly baseUrl: string,
    private readonly timeoutMs: number,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call<T>(
    method: "GET" | "POST",
    path: string,
    schema: z.ZodType<T>,
    opts: { body?: unknown; headers?: Record<string, string> } = {},
  ) {
    const headers: Record<string, string> = { accept: "application/json", ...opts.headers };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const name = (e as Error)?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new ProviderError("timeout", "UPSTREAM_TIMEOUT", "provider did not answer in time", null, true);
      }
      throw new ProviderError("network", "UPSTREAM_UNAVAILABLE", "provider unreachable", null, true);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new ProviderError("redirect", "REDIRECT_REFUSED", "provider answered with a redirect; not followed", res.status, false);
    }
    let body: unknown;
    const isJson = (res.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json");
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    if (!res.ok) {
      const e = ErrorBody.safeParse(body);
      const code = e.success ? e.data.error : `HTTP_${res.status}`;
      const message = e.success && e.data.message ? e.data.message.slice(0, 200) : `provider returned ${res.status}`;
      const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
      throw new ProviderError("http", code, message, res.status, retryable, isJson && e.success);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new ProviderError("invalid_response", "INVALID_UPSTREAM_RESPONSE", "provider response failed validation", res.status, true);
    }
    return { status: res.status, data: parsed.data };
  }

  async listResources(): Promise<Resource[]> {
    return (await this.call("GET", "/resources", z.array(Resource))).data;
  }

  async getResource(resourceId: string): Promise<Resource> {
    return (await this.call("GET", `/resources/${encodeURIComponent(resourceId)}`, Resource)).data;
  }

  async reserve(
    req: { resourceId: string; durationSec: number; payer: string; idempotencyKey: string },
    creds: { agentRef: string; renterKey: string },
  ): Promise<{ status: number; data: ReserveResult }> {
    return this.call("POST", "/rentals", ReserveResult, {
      body: req,
      headers: { "X-Agent-Ref": creds.agentRef, "X-Renter-Key": creds.renterKey },
    });
  }

  async getRental(rentalId: string, renterKey: string): Promise<RentalView> {
    return (await this.call("GET", `/rentals/${encodeURIComponent(rentalId)}`, RentalView, { headers: { "X-Renter-Key": renterKey } }))
      .data;
  }

  /** Task 011 Phase 1A: read-only status view (see RentalStatusView). */
  async getRentalStatus(rentalId: string, renterKey: string): Promise<RentalStatusView> {
    return (
      await this.call("GET", `/rentals/${encodeURIComponent(rentalId)}`, RentalStatusView, { headers: { "X-Renter-Key": renterKey } })
    ).data;
  }

  /** Task 011 Phase 1A: GET /rentals/:id/composition (composite providers only), schema-validated. */
  async getComposition(rentalId: string, renterKey: string): Promise<CompositionResponse> {
    return (
      await this.call("GET", `/rentals/${encodeURIComponent(rentalId)}/composition`, CompositionResponse, {
        headers: { "X-Renter-Key": renterKey },
      })
    ).data;
  }
}
