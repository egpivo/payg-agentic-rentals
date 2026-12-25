// Reservation flow with end-to-end idempotency (Tasks 005.1, 005.2, 005.2.1).
//
// The MCP caller supplies a stable requestId. One requestId ↔ one local record ↔ one provider
// reservation, for ever:
// - first call: generate renterKey (32 CSPRNG bytes) + idempotencyKey, persist them with the
//   immutable request and the bound provider URL, THEN send. Persist failure → nothing is sent.
// - same requestId, same arguments: resolve to the same record (replay a stored result, or resend
//   the stored request with the stored credentials while the outcome is unknown).
// - same requestId, different arguments: CONFLICT, nothing sent.
// - a genuinely new reservation needs a new requestId.
// Outcomes are monotonic: `reserved` is terminal; a delayed error never regresses it, and an
// uncertain answer never closes a record.
import { randomBytes } from "node:crypto";
import type { Capability, PaymentMode } from "./config.ts";
import type { Logger, Redactor } from "./log.ts";
import { type ProviderClient, ProviderError, type RentalView } from "./provider-client.ts";
import {
  type ReservationRecord,
  type ReservationRequest,
  type ReservationSummary,
  type SecretsStore,
  type StoreData,
  StoreError,
} from "./secrets-store.ts";

export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface ReserveOutput extends ReservationSummary {
  requestId: string;
  /** true when the result comes from an earlier attempt of the same requestId. */
  replayed: boolean;
}

/** Provider codes that prove this exact request was decided without creating a reservation. */
const DEFINITIVE_REFUSALS = new Set([
  "OCCUPIED",
  "UNAVAILABLE",
  "INVALID_DURATION",
  "INVALID_PAYER",
  "NOT_FOUND",
  "BAD_REQUEST",
  "INVALID_RENTER_KEY",
]);

// Reservation identity (Task 010.1 audit, see PR #16):
// - The stable renter identity is the secrets home: one SecretsStore per (PAYG_MCP_HOME, provider
//   URL) with a persistent, non-secret `agentRef` created once, plus a fresh renterKey per
//   reservation. A requestId is looked up ONLY inside that store, and a record must carry the
//   store's agentRef (checked below), so a different home/renter can never resolve it.
// - At the provider, idempotency is (agentRef, idempotencyKey) and a replay must present the same
//   renterKey; idempotencyKey and renterKey are random per reservation, never derived from requestId.
// - Idempotency compares the CALLER's arguments. The payer is process identity, not an argument: in
//   mock payment mode every process has its own ephemeral key. The STORED request (original payer)
//   is the one resent, and activation builds the intent from it, so a new payer can neither change
//   the reservation's terms nor pay for it (assertBinding refuses before signing).
const sameRequest = (a: ReservationRequest, b: ReservationRequest) => a.resourceId === b.resourceId && a.durationSec === b.durationSec;
const now = () => new Date().toISOString();
const fromStore = (e: unknown, sent: boolean) => {
  const code = e instanceof StoreError ? e.code : "SECRETS_IO";
  if (code === "SECRETS_PROVIDER_MISMATCH" || code === "SECRETS_UNBOUND") {
    return new ToolError("PROVIDER_MISMATCH", "the local secrets store belongs to another provider configuration; nothing was sent", false);
  }
  return new ToolError(
    "PERSISTENCE_FAILED",
    `local secrets store unavailable (${code})${sent ? "" : "; nothing was sent"}`,
    code === "SECRETS_LOCK_TIMEOUT",
  );
};

type Outcome =
  | { status: "reserved"; result: ReservationSummary }
  | { status: "rejected" | "conflict"; error: string }
  | { status: "pending"; error: string };

export class RentalAgent {
  constructor(
    private readonly provider: ProviderClient,
    private readonly store: SecretsStore,
    private readonly cfg: { capability: Capability; payer: string | null; paymentMode?: PaymentMode },
    private readonly log: Logger,
    private readonly redactor: Redactor,
  ) {
    if (store.providerUrl !== provider.baseUrl) throw new Error("store and provider client are bound to different URLs");
  }

  /** Redactor hook for SecretsStore.onLoad: every key read from disk is registered. */
  static registerAll(redactor: Redactor) {
    return (d: StoreData) => {
      for (const r of d.reservations) {
        redactor.add(r.renterKey);
        if (r.activation?.accessToken) redactor.add(r.activation.accessToken);
      }
    };
  }

  /** Startup check: the store must exist for, or be creatable for, this provider. */
  async open() {
    try {
      return await this.store.read();
    } catch (e) {
      throw fromStore(e, false);
    }
  }

  listResources() {
    return this.wrap(() => this.provider.listResources());
  }

  getResource(resourceId: string) {
    return this.wrap(() => this.provider.getResource(resourceId), { NOT_FOUND: "unknown resourceId" });
  }

  async getRental(rentalId: string): Promise<RentalView> {
    const d = await this.store.read().catch((e) => {
      throw fromStore(e, false);
    });
    const rec = d.reservations.find((r) => r.status === "reserved" && r.result?.rentalId === rentalId);
    if (!rec)
      throw new ToolError("NO_CREDENTIAL", "this MCP holds no credential for that rentalId (only rentals it reserved are readable)", false);
    this.assertBound(rec);
    const view = await this.wrap(() => this.provider.getRental(rentalId, rec.renterKey), { NOT_FOUND: "rental not found" });
    this.assertEvidenceMatchesMode(view);
    return view;
  }

  /**
   * Task 011.0: in MOCK mode a provider view must use the mock evidence vocabulary. A provider that
   * reports another mode, chain evidence or an explorer link is refused instead of being relayed.
   */
  private assertEvidenceMatchesMode(v: RentalView) {
    if (this.cfg.paymentMode === "live") {
      // Task 014A: a live MCP only relays a TestNet provider's view.
      if (v.mode !== "TESTNET") {
        this.log.warn("evidence.mode_mismatch", { rentalId: v.rentalId, providerMode: v.mode ?? null });
        throw new ToolError("EVIDENCE_MODE_MISMATCH", "the provider is not in TESTNET mode, but this MCP runs live; not relayed", false, {
          rentalId: v.rentalId,
        });
      }
      return;
    }
    const bad =
      (v.mode !== undefined && v.mode !== "MOCK") ||
      v.payments.some((p) => p.explorerUrl !== null || p.evidenceSource === "chain" || p.confirmedRound !== null);
    if (bad) {
      this.log.warn("evidence.mode_mismatch", { rentalId: v.rentalId, providerMode: v.mode ?? null });
      throw new ToolError(
        "EVIDENCE_MODE_MISMATCH",
        "the provider reported chain evidence, but this MCP runs in MOCK mode; the evidence was not relayed",
        false,
        { rentalId: v.rentalId },
      );
    }
  }

  async reserve(requestId: string, resourceId: string, durationSec: number): Promise<ReserveOutput> {
    if (this.cfg.capability !== "reserve" || !this.cfg.payer) {
      throw new ToolError(
        "READ_ONLY",
        "reservation is disabled; set PAYG_MCP_CAPABILITY=reserve and PAYG_PAYER_ADDRESS to enable it",
        false,
      );
    }
    const request: ReservationRequest = { resourceId, durationSec, payer: this.cfg.payer };

    let rec: ReservationRecord;
    let existed: boolean;
    try {
      [rec, existed] = await this.store.update((d) => {
        const found = d.reservations.find((r) => r.requestId === requestId);
        if (found) {
          // Stable identity binding: a stored reservation belongs to this store's renter identity.
          if (found.agentRef !== d.agentRef || found.providerUrl !== this.store.providerUrl)
            throw new StoreError("SECRETS_CORRUPT", "reservation is bound to another renter identity");
          return [structuredClone(found), true] as const;
        }
        const fresh: ReservationRecord = {
          requestId,
          providerUrl: this.store.providerUrl,
          agentRef: d.agentRef,
          idempotencyKey: `res-${randomBytes(16).toString("base64url")}`,
          renterKey: randomBytes(32).toString("base64url"),
          request,
          status: "pending",
          result: null,
          lastError: null,
          createdAt: now(),
          updatedAt: now(),
        };
        d.reservations.push(fresh);
        return [structuredClone(fresh), false] as const;
      });
    } catch (e) {
      this.log.warn("reserve.persist_failed", { requestId });
      throw fromStore(e, false);
    }
    this.redactor.add(rec.renterKey);

    if (existed && !sameRequest(rec.request, request)) {
      throw new ToolError(
        "CONFLICT",
        "requestId was already used with different arguments; use a new requestId for a new reservation",
        false,
        {
          requestId,
        },
      );
    }
    if (rec.status === "reserved" && rec.result) return { requestId, ...rec.result, replayed: true };
    if (rec.status === "rejected" || rec.status === "conflict") throw this.closedError(rec);
    return this.submit(rec, existed);
  }

  /** Startup recovery: resend every pending request with its original credentials. */
  async recoverPending(): Promise<{ reserved: string[]; stillPending: string[]; closed: string[] }> {
    const d = await this.open();
    const report = { reserved: [] as string[], stillPending: [] as string[], closed: [] as string[] };
    for (const rec of d.reservations.filter((r) => r.status === "pending")) {
      try {
        await this.submit(rec, true);
        report.reserved.push(rec.requestId);
      } catch (e) {
        const te = e as ToolError;
        (te.code === "RESERVATION_PENDING" || te.retryable ? report.stillPending : report.closed).push(rec.requestId);
      }
    }
    if (report.reserved.length + report.stillPending.length + report.closed.length > 0) this.log.info("reserve.recovery", report);
    return report;
  }

  private assertBound(rec: ReservationRecord) {
    // Defense in depth: the store already refuses other providers.
    if (rec.providerUrl !== this.provider.baseUrl) {
      throw new ToolError("PROVIDER_MISMATCH", "credential is bound to another provider; not sent", false);
    }
  }

  private closedError(rec: ReservationRecord) {
    return rec.status === "conflict"
      ? new ToolError(
          "CONFLICT",
          "the provider reports this reservation's key belongs to other credentials or arguments; needs manual review",
          false,
          {
            requestId: rec.requestId,
          },
        )
      : new ToolError(rec.lastError ?? "REJECTED", "the provider refused this request; use a new requestId to try again", false, {
          requestId: rec.requestId,
        });
  }

  /** Classify a provider answer to POST /rentals. Only known provider-shaped refusals are definitive. */
  private classify(e: ProviderError): Outcome {
    if (e.kind === "http" && e.providerShaped && e.status !== null && e.status >= 400 && e.status < 500) {
      if (e.code === "CONFLICT") return { status: "conflict", error: e.code };
      if (DEFINITIVE_REFUSALS.has(e.code)) return { status: "rejected", error: e.code };
    }
    return { status: "pending", error: e.code };
  }

  private async submit(rec: ReservationRecord, existed: boolean): Promise<ReserveOutput> {
    this.assertBound(rec);
    let outcome: Outcome;
    try {
      const { data } = await this.provider.reserve(
        { ...rec.request, idempotencyKey: rec.idempotencyKey },
        { agentRef: rec.agentRef, renterKey: rec.renterKey },
      );
      outcome = {
        status: "reserved",
        result: {
          rentalId: data.rentalId,
          state: data.state,
          amount: data.amount,
          payTo: data.payTo,
          asset: data.asset,
          holdUntil: data.holdUntil,
        },
      };
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      outcome = this.classify(e);
    }

    let final: ReservationRecord;
    try {
      final = await this.applyOutcome(rec.requestId, outcome);
    } catch (e) {
      // Credentials and request are already on disk; only the outcome is missing.
      throw new ToolError("PERSISTENCE_FAILED", "outcome could not be recorded; retry with the same requestId", true, {
        requestId: rec.requestId,
        cause: e instanceof StoreError ? e.code : "SECRETS_IO",
      });
    }
    if (final.status === "reserved" && final.result) {
      this.log.info("reserve.ok", { requestId: rec.requestId, rentalId: final.result.rentalId });
      return { requestId: rec.requestId, ...final.result, replayed: existed };
    }
    if (final.status === "pending") {
      this.log.warn("reserve.unresolved", { requestId: rec.requestId, cause: final.lastError });
      throw new ToolError(
        "RESERVATION_PENDING",
        "reservation outcome unknown; call reserve_resource again with the same requestId (it resends the same request with the same credentials)",
        true,
        { requestId: rec.requestId, cause: final.lastError },
      );
    }
    this.log.warn("reserve.refused", { requestId: rec.requestId, status: final.status, code: final.lastError });
    throw this.closedError(final);
  }

  /**
   * Monotonic transition. `reserved` is terminal: nothing overwrites it (a different rentalId for
   * the same requestId is logged as a discrepancy and the first one kept). A success beats an
   * earlier refusal. `pending` never overwrites a decided record.
   */
  private applyOutcome(requestId: string, o: Outcome): Promise<ReservationRecord> {
    return this.store.update((d) => {
      const r = d.reservations.find((x) => x.requestId === requestId);
      if (!r) throw new StoreError("SECRETS_CORRUPT", "reservation record disappeared");
      if (r.status === "reserved") {
        if (o.status === "reserved" && o.result.rentalId !== r.result?.rentalId) {
          this.log.warn("reserve.discrepancy", { requestId, kept: r.result?.rentalId, seen: o.result.rentalId });
        }
        return structuredClone(r);
      }
      if (o.status === "reserved") {
        Object.assign(r, { status: "reserved", result: o.result, lastError: null, updatedAt: now() });
      } else if (o.status === "pending") {
        if (r.status === "pending") Object.assign(r, { lastError: o.error, updatedAt: now() });
      } else if (r.status === "pending") {
        Object.assign(r, { status: o.status, lastError: o.error, updatedAt: now() });
      }
      return structuredClone(r);
    });
  }

  private async wrap<T>(fn: () => Promise<T>, messages: Record<string, string> = {}): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ProviderError) throw new ToolError(e.code, messages[e.code] ?? e.message, e.retryable);
      throw e;
    }
  }
}
