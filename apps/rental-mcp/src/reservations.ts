// Reservation flow with recoverable credentials (Task 005.1 contract, Task 005.2 client side).
//
// 1. Look for an unresolved local record with the same request (pending, or reserved but never
//    delivered). If found, resume it with its ORIGINAL idempotencyKey + renterKey.
// 2. Otherwise generate a fresh renterKey (32 CSPRNG bytes, base64url) and idempotencyKey and
//    persist them with the immutable request BEFORE any HTTP call. If persisting fails, nothing
//    is sent.
// 3. Send exactly the persisted request. A lost response leaves the record pending; the next
//    call (or the startup recovery) resends the same request with the same credentials.
// Credentials of an unresolved record are never regenerated.
import { randomBytes, randomUUID } from "node:crypto";
import type { Capability } from "./config.ts";
import type { Logger, Redactor } from "./log.ts";
import { type ProviderClient, ProviderError, type RentalView, type ReserveResult } from "./provider-client.ts";
import { type ReservationRecord, type ReservationRequest, type SecretsStore, StoreError } from "./secrets-store.ts";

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

export interface ReserveOutput {
  rentalId: string;
  state: string;
  amount: string;
  payTo: string;
  asset: ReserveResult["asset"];
  holdUntil: number;
  duplicateOf?: string;
  /** true when this result completes a reservation interrupted earlier (lost response or restart). */
  recovered: boolean;
}

const sameRequest = (a: ReservationRequest, b: ReservationRequest) =>
  a.resourceId === b.resourceId && a.durationSec === b.durationSec && a.payer === b.payer;
const now = () => new Date().toISOString();
const fromProvider = (e: ProviderError, extra?: Record<string, unknown>) => new ToolError(e.code, e.message, e.retryable, extra);
const fromStore = (e: unknown) =>
  e instanceof StoreError
    ? new ToolError(
        "PERSISTENCE_FAILED",
        `local secrets store unavailable (${e.code}); nothing was sent`,
        e.code === "SECRETS_LOCK_TIMEOUT",
      )
    : new ToolError("PERSISTENCE_FAILED", "local secrets store unavailable; nothing was sent", false);

export class RentalAgent {
  constructor(
    private readonly provider: ProviderClient,
    private readonly store: SecretsStore,
    private readonly cfg: { capability: Capability; payer: string | null },
    private readonly log: Logger,
    private readonly redactor: Redactor,
  ) {}

  /** Register every stored secret with the redactor (startup). */
  async loadSecrets() {
    const d = await this.store.read();
    for (const r of d.reservations) this.redactor.add(r.renterKey);
    return d;
  }

  listResources() {
    return this.wrap(() => this.provider.listResources());
  }

  getResource(resourceId: string) {
    return this.wrap(() => this.provider.getResource(resourceId), { NOT_FOUND: "unknown resourceId" });
  }

  async getRental(rentalId: string): Promise<RentalView> {
    const d = await this.store.read().catch((e) => {
      throw fromStore(e);
    });
    const rec = d.reservations.find((r) => r.status === "reserved" && r.rentalId === rentalId);
    if (!rec)
      throw new ToolError("NO_CREDENTIAL", "this MCP holds no credential for that rentalId (only rentals it reserved are readable)", false);
    return this.wrap(() => this.provider.getRental(rentalId, rec.renterKey), { NOT_FOUND: "rental not found" });
  }

  async reserve(resourceId: string, durationSec: number): Promise<ReserveOutput> {
    if (this.cfg.capability !== "reserve" || !this.cfg.payer) {
      throw new ToolError(
        "READ_ONLY",
        "reservation is disabled; set PAYG_MCP_CAPABILITY=reserve and PAYG_PAYER_ADDRESS to enable it",
        false,
      );
    }
    const request: ReservationRequest = { resourceId, durationSec, payer: this.cfg.payer };

    // Resume an unresolved record for the same request, or persist a new one — before sending.
    let rec: ReservationRecord;
    let resumed: boolean;
    try {
      [rec, resumed] = await this.store.update((d) => {
        const open = d.reservations.find(
          (r) => sameRequest(r.request, request) && (r.status === "pending" || (r.status === "reserved" && !r.delivered)),
        );
        if (open) return [structuredClone(open), true] as const;
        const fresh: ReservationRecord = {
          localId: randomUUID(),
          agentRef: d.agentRef,
          idempotencyKey: `res-${randomBytes(16).toString("base64url")}`,
          renterKey: randomBytes(32).toString("base64url"),
          request,
          status: "pending",
          rentalId: null,
          delivered: false,
          lastError: null,
          createdAt: now(),
          updatedAt: now(),
        };
        d.reservations.push(fresh);
        return [structuredClone(fresh), false] as const;
      });
    } catch (e) {
      this.log.warn("reserve.persist_failed", { resourceId });
      throw fromStore(e);
    }
    this.redactor.add(rec.renterKey);

    if (rec.status === "reserved" && rec.rentalId) {
      // Completed by the startup recovery but never returned to the caller.
      const out = await this.submit(rec);
      return { ...out, recovered: true };
    }
    const out = await this.submit(rec);
    return { ...out, recovered: resumed || out.recovered };
  }

  /** Startup recovery: resend every pending reservation with its original request and credentials. */
  async recoverPending(): Promise<{ recovered: string[]; stillPending: string[]; failed: string[] }> {
    const d = await this.loadSecrets();
    const report = { recovered: [] as string[], stillPending: [] as string[], failed: [] as string[] };
    for (const rec of d.reservations.filter((r) => r.status === "pending")) {
      try {
        await this.submit(rec, { deliver: false });
        report.recovered.push(rec.localId);
      } catch (e) {
        const te = e as ToolError;
        (te.retryable ? report.stillPending : report.failed).push(rec.localId);
      }
    }
    if (report.recovered.length + report.stillPending.length + report.failed.length > 0) this.log.info("reserve.recovery", report);
    return report;
  }

  /** Send exactly the persisted request and record the outcome. */
  private async submit(
    rec: ReservationRecord,
    opts: { deliver?: boolean } = {},
  ): Promise<Omit<ReserveOutput, "recovered"> & { recovered: boolean }> {
    const deliver = opts.deliver ?? true;
    let result: { status: number; data: ReserveResult };
    try {
      result = await this.provider.reserve(
        { ...rec.request, idempotencyKey: rec.idempotencyKey },
        { agentRef: rec.agentRef, renterKey: rec.renterKey },
      );
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      if (e.definitive) {
        // The provider decided this exact request. CONFLICT means the key pair is bound to
        // something else: keep the credentials and stop; never regenerate silently.
        const status = e.code === "CONFLICT" ? "conflict" : "rejected";
        await this.setOutcome(rec.localId, { status, lastError: e.code }).catch(() => {});
        this.log.warn("reserve.refused", { localId: rec.localId, code: e.code, status });
        throw fromProvider(e, status === "conflict" ? { localId: rec.localId } : undefined);
      }
      // Unknown outcome (lost response, timeout, 5xx, invalid body): stays pending.
      await this.setOutcome(rec.localId, { status: "pending", lastError: e.code }).catch(() => {});
      this.log.warn("reserve.unresolved", { localId: rec.localId, code: e.code });
      throw new ToolError(
        "RESERVATION_PENDING",
        "reservation outcome unknown; it will be resent with the same credentials (call reserve_resource again with the same arguments, or restart)",
        true,
        { localId: rec.localId, cause: e.code },
      );
    }
    const r = result.data;
    try {
      await this.setOutcome(rec.localId, { status: "reserved", rentalId: r.rentalId, delivered: deliver, lastError: null });
    } catch (e) {
      // The provider holds the reservation and the credentials are already on disk; only the
      // outcome could not be recorded. A retry with the same request recovers it.
      throw new ToolError(
        "PERSISTENCE_FAILED",
        "reserved, but the local record could not be updated; retry the same call to recover it",
        true,
        {
          rentalId: r.rentalId,
          cause: e instanceof StoreError ? e.code : "SECRETS_IO",
        },
      );
    }
    this.log.info("reserve.ok", { localId: rec.localId, rentalId: r.rentalId, duplicate: !!r.duplicateOf });
    return {
      rentalId: r.rentalId,
      state: r.state,
      amount: r.amount,
      payTo: r.payTo,
      asset: r.asset,
      holdUntil: r.holdUntil,
      ...(r.duplicateOf ? { duplicateOf: r.duplicateOf } : {}),
      recovered: !!r.duplicateOf,
    };
  }

  private setOutcome(localId: string, patch: Partial<Pick<ReservationRecord, "status" | "rentalId" | "delivered" | "lastError">>) {
    return this.store.update((d) => {
      const r = d.reservations.find((x) => x.localId === localId);
      if (!r) throw new StoreError("SECRETS_CORRUPT", "reservation record disappeared");
      Object.assign(r, patch, { updatedAt: now() });
    });
  }

  private async wrap<T>(fn: () => Promise<T>, messages: Record<string, string> = {}): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ProviderError) {
        throw new ToolError(e.code, messages[e.code] ?? e.message, e.retryable);
      }
      throw e;
    }
  }
}
