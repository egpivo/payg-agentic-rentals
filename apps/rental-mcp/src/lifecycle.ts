// Rental lifecycle after reservation (Task 005.6): activate_rental, operate_device, release_rental.
//
// activate(rentalId)
//   1. the rental must be one this MCP reserved (its renterKey is in the local secrets store);
//   2. paymentId is DETERMINISTIC per rental (`act-<sha256(rentalId)>`): one activation payment per
//      rental, ever. A duplicate or retried call finds the same journal record;
//   3. no journal record yet → fetch the provider's x402 quote (402 PAYMENT-REQUIRED), persist the
//      accepted requirement locally, build the intent (bound to the reservation) and pay() through
//      the PaymentCoordinator (policy → GuardedSigner → journal → X402ProviderSubmitter);
//      journal record exists → pay() again with the STORED intent: the coordinator never re-signs,
//      it resubmits the same bytes / txId (unknown outcomes keep their original transaction);
//   4. the access token from the provider's activation response is written to the secrets store
//      by the transport BEFORE the payment is reported settled. It never leaves this module.
//   5. A3-P1-1: if the payment is CONFIRMED but no token was received (the activation response was
//      lost and the provider never re-sends a token), the token is recovered by rotation:
//      POST /rentals/{id}/access-token/rotate (renterKey). This never pays or signs. If rotation
//      fails, the tool fails (retryable) — a confirmed payment without a token is never reported as
//      a usable activation.
//
// Tool outputs contain ids and states only: never renterKeys, access tokens, signed bytes or keys.
import { createHash } from "node:crypto";
import type { Logger, Redactor } from "./log.ts";
import {
  buildIntent,
  IntentError,
  type PaymentCoordinator,
  PaymentError,
  type PaymentIntent,
  type PaymentJournal,
  type PaymentStatus,
  type ProviderTransport,
  type TransportResult,
  type X402AvmPaymentPayload,
} from "./payments/index.ts";
import { ToolError } from "./reservations.ts";
import { type ReservationRecord, type SecretsStore, StoreError } from "./secrets-store.ts";

export const activationPaymentId = (rentalId: string) => `act-${createHash("sha256").update(rentalId).digest("hex").slice(0, 40)}`;

const nowIso = () => new Date().toISOString();

interface RawResponse {
  status: number;
  body: any;
  headers: Headers;
}

/** Minimal HTTP helper: timeout, no redirects, sanitized failures (null = no answer). */
async function rawCall(
  fetchImpl: typeof fetch,
  url: string,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: unknown },
  timeoutMs: number,
): Promise<RawResponse | null> {
  try {
    const res = await fetchImpl(url, {
      method: init.method,
      headers: { accept: "application/json", ...(init.body !== undefined ? { "content-type": "application/json" } : {}), ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body: any = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body, headers: res.headers };
  } catch {
    return null;
  }
}

const encodeHeader = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8").toString("base64");
const decodeHeader = (h: string): any => {
  try {
    return JSON.parse(Buffer.from(h, "base64").toString("utf8"));
  } catch {
    return null;
  }
};

/** Policy violation codes that may be shown to the agent (payments/policy.ts PolicyViolation). */
const POLICY_VIOLATION_CODES = new Set([
  "POLICY_MISSING",
  "OVER_PER_TX_LIMIT",
  "OVER_SESSION_LIMIT",
  "OVER_DAILY_LIMIT",
  "PROVIDER_NOT_ALLOWED",
  "RECIPIENT_NOT_ALLOWED",
  "ASSET_NOT_ALLOWED",
  "NETWORK_NOT_ALLOWED",
  "OPTIN_NOT_ALLOWED",
  "OPTIN_INVALID",
]);
const policyHint = (v: string[]) =>
  v.includes("POLICY_MISSING")
    ? "No spending policy is configured for this MCP home: the owner must create policy.json (the agent cannot)."
    : "Only the owner can change the spending policy.";

export interface LifecycleDeps {
  store: SecretsStore;
  /** Normalized provider URL (same as the store's binding). */
  providerUrl: string;
  /** Device endpoint base URL (device-sim); the access token is only ever sent here. */
  deviceUrl: string;
  /** May be attached later (the coordinator's submitter needs this lifecycle's transport). */
  coordinator?: PaymentCoordinator;
  journal: PaymentJournal;
  network: string;
  nowSec: () => number;
  log: Logger;
  redactor: Redactor;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ActivateOutput {
  rentalId: string;
  state: "ACTIVE";
  paymentId: string;
  txId: string | null;
  /** The access token is held in the local secrets store; it is never part of a tool response. */
  accessToken: "stored_locally";
  replayed: boolean;
  /** Set when the token was obtained by rotation after a lost activation response. */
  tokenRecovered?: true;
}

export class RentalLifecycle {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  constructor(private readonly d: LifecycleDeps) {
    if (d.store.providerUrl !== d.providerUrl) throw new Error("store and lifecycle are bound to different provider URLs");
    this.fetchImpl = d.fetchImpl ?? fetch;
    this.timeoutMs = d.timeoutMs ?? 10_000;
  }

  private coordinator: PaymentCoordinator | null = null;
  useCoordinator(c: PaymentCoordinator) {
    this.coordinator = c;
    return this;
  }
  private get pay(): PaymentCoordinator {
    const c = this.coordinator ?? this.d.coordinator;
    if (!c) throw new ToolError("PAYMENTS_DISABLED", "no payment coordinator is configured", false);
    return c;
  }

  // ------------------------------------------------------------------ store helpers
  private async record(rentalId: string): Promise<ReservationRecord> {
    let data: Awaited<ReturnType<SecretsStore["read"]>>;
    try {
      data = await this.d.store.read();
    } catch (e) {
      throw new ToolError(
        "PERSISTENCE_FAILED",
        `local secrets store unavailable (${e instanceof StoreError ? e.code : "SECRETS_IO"})`,
        false,
      );
    }
    const rec = data.reservations.find((r) => r.status === "reserved" && r.result?.rentalId === rentalId);
    if (!rec) throw new ToolError("NO_CREDENTIAL", "this MCP holds no credential for that rentalId (only rentals it reserved)", false);
    if (rec.providerUrl !== this.d.providerUrl)
      throw new ToolError("PROVIDER_MISMATCH", "credential is bound to another provider; not sent", false);
    return rec;
  }

  private patchActivation(rentalId: string, fn: (rec: ReservationRecord) => void) {
    return this.d.store.update((data) => {
      const r = data.reservations.find((x) => x.status === "reserved" && x.result?.rentalId === rentalId);
      if (!r) throw new StoreError("SECRETS_CORRUPT", "reservation record disappeared");
      fn(r);
      return structuredClone(r);
    });
  }

  // ------------------------------------------------------------------ provider transport
  /** ProviderTransport for X402ProviderSubmitter: POST /rentals/{id}/activate with PAYMENT-SIGNATURE. */
  transport(): ProviderTransport {
    return {
      activate: async (req) => {
        const rec = await this.record(req.rentalId);
        const accepted = rec.activation?.accepted;
        if (!accepted) return { kind: "pending", reason: "no_stored_requirement" };
        const header = encodeHeader(this.payloadFor(req.payment, accepted));
        const res = await rawCall(
          this.fetchImpl,
          `${this.d.providerUrl}/rentals/${encodeURIComponent(req.rentalId)}/activate`,
          { method: "POST", headers: { "X-Renter-Key": rec.renterKey, "PAYMENT-SIGNATURE": header } },
          this.timeoutMs,
        );
        return this.mapActivation(req.rentalId, req.txId, res);
      },
      status: async (req) => this.lookupTx(req.rentalId, req.txId),
    };
  }

  /** The signed payload with `accepted` replaced by the provider's full requirement (after checking it is the same terms). */
  private payloadFor(p: X402AvmPaymentPayload, accepted: Record<string, unknown>) {
    for (const k of ["scheme", "network", "asset", "amount", "payTo"] as const) {
      if (accepted[k] !== p.accepted[k]) throw new Error("stored requirement differs from the signed terms");
    }
    return { ...p, accepted };
  }

  private async mapActivation(rentalId: string, txId: string, res: RawResponse | null): Promise<TransportResult> {
    if (!res) return { kind: "pending", reason: "no_response" };
    const code = typeof res.body?.error === "string" ? res.body.error : null;
    if (res.status === 200 && res.body?.rental?.state === "ACTIVE") {
      if (res.body.payment?.txId !== txId) return { kind: "pending", reason: "active_with_other_tx" };
      const token = typeof res.body.accessToken === "string" ? res.body.accessToken : null;
      if (token) {
        this.d.redactor.add(token);
        // Persist BEFORE reporting settlement. A failure throws → the coordinator keeps the payment open.
        await this.patchActivation(rentalId, (r) => {
          if (r.activation) Object.assign(r.activation, { state: "active", accessToken: token, updatedAt: nowIso() });
        });
      }
      return { kind: "settled", txId, evidence: `provider:${rentalId}` };
    }
    if (res.status === 402) return { kind: "refused", definitive: true, code: code ?? "PAYMENT_REFUSED" };
    if (res.status === 409 && code === "PAYER_MISMATCH") return { kind: "refused", definitive: true, code };
    if (res.status === 410 && code === "HOLD_EXPIRED" && !res.body?.refund) return { kind: "refused", definitive: true, code };
    return { kind: "pending", reason: code ?? `http_${res.status}` };
  }

  private async lookupTx(rentalId: string, txId: string): Promise<TransportResult> {
    const rec = await this.record(rentalId);
    const res = await rawCall(
      this.fetchImpl,
      `${this.d.providerUrl}/rentals/${encodeURIComponent(rentalId)}`,
      { method: "GET", headers: { "X-Renter-Key": rec.renterKey } },
      this.timeoutMs,
    );
    const p = Array.isArray(res?.body?.payments) ? res?.body.payments.find((x: any) => x?.txId === txId) : null;
    if (p?.status === "confirmed") return { kind: "settled", txId, evidence: `provider:${rentalId}` };
    return { kind: "pending", reason: p ? `provider_${p.status}` : "not_seen" };
  }

  // ------------------------------------------------------------------ tools
  async activate(rentalId: string): Promise<ActivateOutput> {
    const rec = await this.record(rentalId);
    const paymentId = activationPaymentId(rentalId);
    if (rec.activation?.state === "released") throw new ToolError("RENTAL_ENDED", "this rental was released", false, { rentalId });
    if (rec.activation?.state === "active") {
      const st = await this.pay.status(paymentId).catch(() => null);
      return { rentalId, state: "ACTIVE", paymentId, txId: st?.txId ?? null, accessToken: "stored_locally", replayed: true };
    }

    const journaled = (await this.d.journal.read()).payments.find((p) => p.paymentId === paymentId);
    let intent: PaymentIntent;
    if (journaled) {
      intent = journaled.intent; // never a new intent for an existing payment
    } else {
      intent = await this.quoteIntent(rec, paymentId);
    }

    let st: PaymentStatus;
    try {
      st = await this.pay.pay(intent);
    } catch (e) {
      if (e instanceof PaymentError) {
        // A signed payment with an open outcome is reported as pending with its ORIGINAL txId.
        const cur = await this.pay.status(paymentId).catch(() => null);
        if (cur && ["signed", "submitted", "unknown", "confirmed", "rejected"].includes(cur.state))
          return this.outcome(rentalId, cur, !!journaled);
        throw new ToolError(e.code, "payment was not made", e.retryable, { rentalId, paymentId });
      }
      throw e;
    }
    return this.outcome(rentalId, st, !!journaled);
  }

  private async outcome(rentalId: string, st: PaymentStatus, replayed: boolean): Promise<ActivateOutput> {
    const details = { rentalId, paymentId: st.paymentId, txId: st.txId, paymentState: st.state };
    if (st.state === "confirmed") {
      const rec = await this.record(rentalId);
      if (rec.activation?.accessToken) {
        return { rentalId, state: "ACTIVE", paymentId: st.paymentId, txId: st.txId, accessToken: "stored_locally", replayed };
      }
      // Paid and confirmed, but the token never reached us: recover it by rotation (no payment, no signature).
      this.d.log.warn("activate.token_missing", { rentalId });
      await this.recoverToken(rec, details);
      return {
        rentalId,
        state: "ACTIVE",
        paymentId: st.paymentId,
        txId: st.txId,
        accessToken: "stored_locally",
        replayed,
        tokenRecovered: true,
      };
    }
    if (st.state === "rejected") {
      const policyViolations = st.reason === "POLICY_DENIED" ? await this.policyViolations(st.paymentId) : [];
      throw new ToolError(
        "PAYMENT_REJECTED",
        policyViolations.length
          ? `the local spending policy denied this payment (${policyViolations.join(", ")}); nothing was signed or settled. ${policyHint(policyViolations)}`
          : "the activation payment was refused; it was not settled",
        false,
        { ...details, reason: st.reason, ...(policyViolations.length ? { policyViolations } : {}) },
      );
    }
    throw new ToolError(
      "PAYMENT_PENDING",
      "payment outcome is not known yet; call activate_rental again with the same rentalId (the same signed transaction is reused, nothing is re-signed)",
      true,
      details,
    );
  }

  /**
   * Task 011.0: the specific policy violations of a denied payment, read from the journal's recorded
   * authorization decision (the coordinator already records them; nothing in payments/ changes).
   * Only the known violation codes pass: no policy contents, limits, paths or other detail.
   */
  private async policyViolations(paymentId: string): Promise<string[]> {
    const rec = (await this.d.journal.read().catch(() => null))?.payments.find((p) => p.paymentId === paymentId);
    const reasons = rec?.authorization?.decision === "deny" ? rec.authorization.reasons : [];
    return [...new Set(reasons.filter((r: string) => POLICY_VIOLATION_CODES.has(r)))];
  }

  /**
   * Obtain a fresh access token for a rental whose activation payment is CONFIRMED (caller checks).
   * Errors are sanitized and never carry token material. Never triggers a payment or signature.
   */
  private async recoverToken(rec: ReservationRecord, details: Record<string, unknown>): Promise<void> {
    const rentalId = rec.result?.rentalId as string;
    const res = await rawCall(
      this.fetchImpl,
      `${this.d.providerUrl}/rentals/${encodeURIComponent(rentalId)}/access-token/rotate`,
      { method: "POST", headers: { "X-Renter-Key": rec.renterKey } },
      this.timeoutMs,
    );
    const token = res?.status === 200 && typeof res.body?.accessToken === "string" ? (res.body.accessToken as string) : null;
    if (!token) {
      const code = typeof res?.body?.error === "string" ? res.body.error : res ? `HTTP_${res.status}` : "UPSTREAM_UNAVAILABLE";
      const retryable = !res || res.status >= 500 || code === "PAYMENT_IN_PROGRESS";
      this.d.log.warn("activate.token_recovery_failed", { rentalId, code });
      throw new ToolError(
        "TOKEN_RECOVERY_FAILED",
        "payment is confirmed but the access token could not be recovered; call activate_rental again (nothing will be paid or signed again)",
        retryable,
        { ...details, providerCode: code },
      );
    }
    this.d.redactor.add(token);
    await this.patchActivation(rentalId, (r) => {
      if (r.activation) Object.assign(r.activation, { state: "active", accessToken: token, updatedAt: nowIso() });
    });
    this.d.log.info("activate.token_recovered", { rentalId });
  }

  /** 402 quote → persisted requirement → intent. Nothing is signed here. */
  private async quoteIntent(rec: ReservationRecord, paymentId: string): Promise<PaymentIntent> {
    const rentalId = rec.result?.rentalId as string;
    const res = await rawCall(
      this.fetchImpl,
      `${this.d.providerUrl}/rentals/${encodeURIComponent(rentalId)}/activate`,
      { method: "POST", headers: { "X-Renter-Key": rec.renterKey } },
      this.timeoutMs,
    );
    if (!res) throw new ToolError("UPSTREAM_UNAVAILABLE", "provider unreachable; nothing was paid", true, { rentalId });
    if (res.status !== 402) {
      const code = typeof res.body?.error === "string" ? res.body.error : `HTTP_${res.status}`;
      throw new ToolError(code, "provider did not offer a payment quote; nothing was paid", res.status >= 500, { rentalId });
    }
    const pr = decodeHeader(res.headers.get("PAYMENT-REQUIRED") ?? "");
    const accepted = Array.isArray(pr?.accepts)
      ? pr.accepts.find((a: any) => a?.scheme === "exact" && a?.network === this.d.network)
      : null;
    if (!accepted || typeof accepted !== "object") throw new ToolError("INVALID_QUOTE", "provider quote unusable; nothing was paid", false);
    const nowSec = this.d.nowSec();
    let intent: PaymentIntent;
    try {
      intent = buildIntent({
        paymentId,
        reservation: rec,
        quote: {
          providerUrl: this.d.providerUrl,
          rentalId,
          network: String(accepted.network),
          payTo: String(accepted.payTo),
          asaId: String(accepted.asset),
          amount: String(accepted.amount),
          expiresAt: nowSec + Number(accepted.maxTimeoutSeconds ?? 0),
          ...(typeof accepted.extra?.feePayer === "string" ? { feePayer: accepted.extra.feePayer } : {}),
        },
        expectedNetwork: this.d.network,
        nowSec,
      });
    } catch (e) {
      if (e instanceof IntentError)
        throw new ToolError(e.code, "provider quote does not match the reservation; nothing was paid", false, { rentalId });
      throw new ToolError("INVALID_QUOTE", "provider quote unusable; nothing was paid", false, { rentalId });
    }
    await this.patchActivation(rentalId, (r) => {
      if (!r.activation || r.activation.state === "quoted") {
        r.activation = { paymentId, accepted: structuredClone(accepted), state: "quoted", updatedAt: nowIso() };
      }
    });
    return intent;
  }

  async operate(rentalId: string, operation: string) {
    const rec = await this.record(rentalId);
    const token = rec.activation?.state === "active" ? rec.activation.accessToken : undefined;
    if (!token)
      throw new ToolError("RENTAL_NOT_ACTIVE", "no active access for this rental (not activated, or released)", false, { rentalId });
    const resourceId = rec.request.resourceId;
    const res = await rawCall(
      this.fetchImpl,
      `${this.d.deviceUrl}/device/${encodeURIComponent(resourceId)}/operations`,
      { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: { operation } },
      this.timeoutMs,
    );
    if (!res) throw new ToolError("DEVICE_UNAVAILABLE", "device unreachable", true, { rentalId });
    if (res.status === 200) {
      const b = res.body ?? {};
      return { rentalId, resourceId, operation: b.operation, result: b.result, sequence: b.sequence, at: b.at };
    }
    const code = typeof res.body?.error === "string" ? res.body.error : `HTTP_${res.status}`;
    throw new ToolError(code, "the device refused the operation", res.status >= 500, { rentalId });
  }

  async release(rentalId: string) {
    const rec = await this.record(rentalId);
    // A3 review P2: never release (and drop local state) while our activation payment is in flight.
    if (this.coordinator ?? this.d.coordinator) {
      const st = await this.pay.status(activationPaymentId(rentalId)).catch(() => null);
      if (st && ["signed", "submitted", "unknown"].includes(st.state))
        throw new ToolError(
          "PAYMENT_PENDING",
          "the activation payment outcome is not known yet; resolve it with activate_rental before releasing",
          true,
          { rentalId, paymentId: st.paymentId, txId: st.txId, paymentState: st.state },
        );
    }
    const res = await rawCall(
      this.fetchImpl,
      `${this.d.providerUrl}/rentals/${encodeURIComponent(rentalId)}/release`,
      { method: "POST", headers: { "X-Renter-Key": rec.renterKey } },
      this.timeoutMs,
    );
    if (!res) throw new ToolError("UPSTREAM_UNAVAILABLE", "provider unreachable; retry release_rental", true, { rentalId });
    if (res.status !== 200) {
      const code = typeof res.body?.error === "string" ? res.body.error : `HTTP_${res.status}`;
      throw new ToolError(code, "the provider did not release the rental", res.status >= 500, { rentalId });
    }
    await this.patchActivation(rentalId, (r) => {
      if (r.activation) {
        r.activation.state = "released";
        delete r.activation.accessToken; // revoked by the provider; drop the local copy
        r.activation.updatedAt = nowIso();
      }
    });
    const b = res.body;
    return { rentalId, state: b.state, endReason: b.endReason, endedAt: b.endedAt, replayed: !!b.duplicateOf };
  }
}
