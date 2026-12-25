// Task 011 Phase 1A: read-only views behind the MCP tools list_rentals, get_composition,
// get_payment_evidence and get_policy (and, in Phase 1B, the local dashboard API).
//
// Read-only by construction:
// - local files are only READ: the secrets store (read(), which at most creates an empty store for
//   this home, exactly as at startup), the payment journal (readExisting(): never creates it) and
//   policy.json (readExisting(): never created, never modified);
// - provider calls are GETs only (GET /rentals/:id and GET /rentals/:id/composition, authorized
//   with the renterKey this home stored for that rental);
// - nothing here imports or calls the payment coordinator, the signer, the submitter, activation,
//   release, token rotation or recovery.
// Only rentals this home reserved are visible (credential lookup in this home's store, bound to its
// agentRef and provider URL). renterKeys, access tokens, signed bytes and policy internals are never
// returned (disclosure matrix: docs/architecture/rental-visibility.md).
import {
  type CompositionNode,
  type CompositionResponse,
  primitiveNode,
  READ_MODEL_VERSION,
  type RefundView,
  summarize,
} from "@payg/rental-domain";
import { isTestnetSigned, settlementLabel } from "./cli/settlement-label.ts";
import type { Capability, PaymentMode } from "./config.ts";
import type { Logger } from "./log.ts";
import {
  type ChainEvidence,
  type PaymentJournal,
  type PaymentRecord,
  type PolicySource,
  publicStatus,
  type SpendingPolicy,
} from "./payments/index.ts";
import { type ProviderClient, ProviderError, type RentalStatusView } from "./provider-client.ts";
import { ToolError } from "./reservations.ts";
import { type ReservationRecord, type SecretsStore, StoreError } from "./secrets-store.ts";

export type RentalCategory = "active" | "pending" | "ended" | "refund" | "refused" | "unknown";
export const RENTAL_CATEGORIES = ["active", "pending", "ended", "refund", "refused", "unknown"] as const;

export interface RentalListItem {
  rentalId: string | null;
  requestId: string;
  resourceId: string;
  durationSec: number;
  category: RentalCategory;
  /** Provider state read now (null when not read: not reserved, or the provider did not answer). */
  state: string | null;
  /** Composite internal state when the provider is a composite (refund states live here). */
  compositeState: string | null;
  refund: "none" | "owed" | "submitted" | "refunded" | null;
  reservation: ReservationRecord["status"];
  activation: "none" | "quoted" | "active" | "released";
  freshness: "LIVE" | "UNKNOWN";
  reason: string | null;
  createdAt: string;
}

const TERMINAL = new Set(["ENDED", "EXPIRED"]);

/** Category from what the provider reported NOW; never optimistic. */
export function categorize(rec: ReservationRecord, v: RentalStatusView | null): RentalCategory {
  if (rec.status === "rejected" || rec.status === "conflict") return "refused";
  if (rec.status === "pending") return "pending";
  if (!v) return "unknown";
  const refund = v.composite?.refund?.status;
  if (v.error === "REFUND_OWED" || v.error === "REFUNDED" || (refund && refund !== "none")) return "refund";
  if (v.error === "COMPONENT_UNAVAILABLE") return "ended";
  if (v.state === "ACTIVE") return "active";
  if (v.state && TERMINAL.has(v.state)) return "ended";
  if (v.state === "HELD" || v.state === "SETTLING" || v.state === "UNKNOWN") return "pending";
  return "unknown";
}

export interface ReaderDeps {
  provider: ProviderClient;
  store: SecretsStore;
  journal: PaymentJournal;
  policy: PolicySource;
  mode: PaymentMode;
  capability: Capability;
  log: Logger;
  /**
   * Task 014A (live only): independent TestNet indexer evidence. A TestNet-signed payment is
   * labelled "testnet" only when this source observes its txId present inside the signed validity
   * window. Absent → never "testnet" (fail closed).
   */
  chainEvidence?: ChainEvidence;
}

const storeErr = (e: unknown) =>
  new ToolError(
    "PERSISTENCE_FAILED",
    `local store unavailable (${e instanceof StoreError ? e.code : "SECRETS_IO"})`,
    e instanceof StoreError && e.code === "SECRETS_LOCK_TIMEOUT",
  );
const upstream = (e: unknown) => {
  if (e instanceof ProviderError) return new ToolError(e.code, e.message, e.retryable);
  return e;
};

export class RentalReader {
  /** txIds this reader has observed present on TestNet (presence is final; absence is never cached). */
  private readonly chainSeen = new Set<string>();
  constructor(private readonly d: ReaderDeps) {}

  /** Task 014A: independent chain check for one TestNet-signed, provider-confirmed record. */
  private async chainPresent(p: PaymentRecord): Promise<boolean> {
    const src = this.d.chainEvidence;
    if (this.d.mode !== "live" || !src || !p.signature || !p.transaction) return false;
    if (!isTestnetSigned(p.signature) || p.state !== "confirmed") return false;
    if (this.chainSeen.has(p.signature.txId)) return true;
    try {
      const obs = await src.observe({
        intent: p.intent,
        txId: p.signature.txId,
        firstValidRound: p.transaction.firstValid,
        lastValidRound: p.transaction.lastValid,
      });
      if (obs.status === "present") this.chainSeen.add(p.signature.txId);
      return obs.status === "present";
    } catch {
      return false;
    }
  }

  private async records() {
    const data = await this.d.store.read().catch((e) => {
      throw storeErr(e);
    });
    // Defense in depth: the store already refuses foreign agentRefs and other providers.
    return data.reservations.filter((r) => r.agentRef === data.agentRef && r.providerUrl === this.d.provider.baseUrl);
  }

  private async credential(rentalId: string) {
    const rec = (await this.records()).find((r) => r.status === "reserved" && r.result?.rentalId === rentalId);
    if (!rec)
      throw new ToolError("NO_CREDENTIAL", "this MCP holds no credential for that rentalId (only rentals it reserved are readable)", false);
    return rec;
  }

  /** MOCK mode: a provider reporting another mode or chain evidence is refused, as in get_rental. */
  private assertMode(v: {
    mode?: string;
    payments: { evidenceSource: string | null; explorerUrl: string | null; confirmedRound: number | null }[];
  }) {
    if (this.d.mode === "live") {
      // Task 014A: a live MCP only relays a TestNet provider; mock evidence is never shown as TestNet.
      if (v.mode !== "TESTNET")
        throw new ToolError("EVIDENCE_MODE_MISMATCH", "the provider is not in TESTNET mode, but this MCP runs live; not relayed", false);
      return;
    }
    if (
      (v.mode !== undefined && v.mode !== "MOCK") ||
      v.payments.some((p) => p.explorerUrl !== null || p.evidenceSource === "chain" || p.confirmedRound !== null)
    )
      throw new ToolError(
        "EVIDENCE_MODE_MISMATCH",
        "the provider reported chain evidence, but this MCP runs in MOCK mode; not relayed",
        false,
      );
  }

  // ------------------------------------------------------------------ list_rentals
  async listRentals(q: { category?: RentalCategory; limit?: number; cursor?: string }) {
    const limit = Math.min(Math.max(q.limit ?? 20, 1), 50);
    const all = (await this.records()).sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    const start = q.cursor ? all.findIndex((r) => r.requestId === q.cursor) + 1 : 0;
    if (q.cursor && start === 0) throw new ToolError("BAD_CURSOR", "unknown cursor", false);
    const items: RentalListItem[] = [];
    let i = start;
    // A category filter needs the live state, so the page is filled from the provider in order.
    for (; i < all.length && items.length < limit; i++) {
      const it = await this.item(all[i]);
      if (!q.category || it.category === q.category) items.push(it);
    }
    return {
      schemaVersion: READ_MODEL_VERSION,
      items,
      nextCursor: i < all.length ? all[i - 1].requestId : null,
      counts: countBy(items.map((x) => x.category)),
    };
  }

  private async item(rec: ReservationRecord): Promise<RentalListItem> {
    let v: RentalStatusView | null = null;
    let reason: string | null = null;
    if (rec.status === "reserved" && rec.result) {
      try {
        v = await this.d.provider.getRentalStatus(rec.result.rentalId, rec.renterKey);
        this.assertMode(v);
      } catch (e) {
        if (e instanceof ToolError) throw e;
        v = null;
        reason = e instanceof ProviderError ? e.code : "UPSTREAM_ERROR";
      }
    }
    return {
      rentalId: rec.result?.rentalId ?? null,
      requestId: rec.requestId,
      resourceId: rec.request.resourceId,
      durationSec: rec.request.durationSec,
      category: categorize(rec, v),
      state: v?.state ?? null,
      compositeState: v?.composite?.state ?? null,
      refund: v?.composite?.refund?.status ?? null,
      reservation: rec.status,
      activation: rec.activation?.state ?? "none",
      freshness: v ? "LIVE" : "UNKNOWN",
      reason,
      createdAt: rec.createdAt,
    };
  }

  // ------------------------------------------------------------------ get_composition
  async getComposition(rentalId: string): Promise<{
    schemaVersion: number;
    rentalId: string;
    root: CompositionNode;
    refund: RefundView | null;
    summary: ReturnType<typeof summarize>;
  }> {
    const rec = await this.credential(rentalId);
    try {
      const v = await this.d.provider.getRentalStatus(rentalId, rec.renterKey);
      this.assertMode(v);
      if (v.composite) {
        const c: CompositionResponse = await this.d.provider.getComposition(rentalId, rec.renterKey);
        if (c.rentalId !== rentalId) throw new ToolError("INVALID_UPSTREAM_RESPONSE", "composition is for another rental", true);
        if ((this.d.mode === "mock" && c.mode !== "MOCK") || (this.d.mode === "live" && c.mode !== "TESTNET"))
          throw new ToolError("EVIDENCE_MODE_MISMATCH", "the provider reported a non-MOCK composition; not relayed", false);
        return { schemaVersion: READ_MODEL_VERSION, rentalId, root: c.root, refund: c.refund, summary: summarize(c.root) };
      }
      // A primitive rental: the same node shape, no children.
      const root = primitiveNode(
        {
          resourceId: v.resourceId,
          state: v.state ?? "UNKNOWN",
          holdUntil: v.holdUntil,
          activatedAt: v.activatedAt,
          exclusiveUntil: v.exclusiveUntil,
          endedAt: v.endedAt,
          payments: v.payments,
        },
        { path: "", role: null, providerId: null, observedAt: Math.floor(Date.now() / 1000) },
      );
      return { schemaVersion: READ_MODEL_VERSION, rentalId, root, refund: null, summary: summarize(root) };
    } catch (e) {
      throw upstream(e);
    }
  }

  // ------------------------------------------------------------------ get_payment_evidence
  async getPaymentEvidence(rentalId: string) {
    const rec = await this.credential(rentalId);
    const journal = await this.d.journal.readExisting().catch((e) => {
      throw storeErr(e);
    });
    const mine = (journal?.payments ?? []).filter((p: PaymentRecord) => p.intent.rentalId === rentalId);
    const local = [];
    for (const p of mine) local.push(localPayment(p, await this.chainPresent(p)));
    let provider: Awaited<ReturnType<ProviderClient["getRentalStatus"]>> | null = null;
    let providerError: string | null = null;
    try {
      provider = await this.d.provider.getRentalStatus(rentalId, rec.renterKey);
      this.assertMode(provider);
    } catch (e) {
      if (e instanceof ToolError) throw e;
      providerError = e instanceof ProviderError ? e.code : "UPSTREAM_ERROR";
    }
    const refundStatus = provider?.composite?.refund?.status ?? null;
    return {
      schemaVersion: READ_MODEL_VERSION,
      rentalId,
      // The customer's own journal: what this MCP authorized/signed/submitted and what was confirmed.
      customer: local,
      // What the provider reports for the same rental (its own record; MOCK vocabulary).
      provider: provider
        ? {
            freshness: "LIVE" as const,
            payments: provider.payments.map((p) => ({
              kind: p.kind,
              txId: p.txId,
              status: p.status,
              amount: p.amount,
              asaId: p.asaId,
              evidenceSource: p.evidenceSource,
              confirmation: p.mock?.confirmation ?? null,
              settledAt: p.settledAt,
              confirmedRound: p.confirmedRound,
              explorerUrl: p.explorerUrl,
            })),
          }
        : { freshness: "UNKNOWN" as const, payments: [], reason: providerError },
      refund: {
        // REFUND_DUE (owed, not sent) / REFUND_PENDING (submitted, not verified) / REFUNDED (verified).
        status: refundStatus,
        compositeState: provider?.composite?.state ?? null,
        stage:
          refundStatus === "refunded"
            ? "REFUNDED"
            : refundStatus === "submitted"
              ? "REFUND_PENDING"
              : refundStatus === "owed"
                ? provider?.composite?.state === "REFUND_PENDING"
                  ? "REFUND_PENDING"
                  : "REFUND_DUE"
                : null,
      },
      note:
        this.d.mode === "live"
          ? "TESTNET: Algorand TestNet transactions with TestNet USDC (no monetary value). Only a 'testnet' label means the provider confirmed the payment AND this reader found the txId on the TestNet indexer."
          : "MOCK: txIds are mock settlement ids; nothing was sent to a blockchain. Only a 'mock' label means a confirmed mock settlement.",
    };
  }

  // ------------------------------------------------------------------ get_policy
  async getPolicy() {
    let policy: SpendingPolicy | null = null;
    let status: "configured" | "missing" | "unreadable" = "missing";
    let code: string | null = null;
    try {
      policy = await this.d.policy.load();
      status = policy ? "configured" : "missing";
    } catch (e) {
      status = "unreadable";
      code = e instanceof StoreError ? e.code : "POLICY_UNREADABLE";
    }
    const reasons: string[] = [];
    if (this.d.capability !== "reserve") reasons.push("READ_ONLY_CAPABILITY");
    if (status === "missing") reasons.push("POLICY_MISSING");
    if (status === "unreadable") reasons.push(code ?? "POLICY_UNREADABLE");
    const providerAllowed = policy ? policy.allowedProviders.includes(this.d.provider.baseUrl) : false;
    if (policy && !providerAllowed) reasons.push("PROVIDER_NOT_ALLOWED");
    if (policy && BigInt(policy.maxPerTx) === 0n) reasons.push("OVER_PER_TX_LIMIT");
    return {
      schemaVersion: READ_MODEL_VERSION,
      policy: status,
      paymentsAllowed: reasons.length === 0,
      reasons,
      capability: this.d.capability,
      // The owner's own limits (base units). Allow-lists are summarized, never listed.
      limits: policy ? { maxPerTx: policy.maxPerTx, maxPerSession: policy.maxPerSession, maxPerDay: policy.maxPerDay } : null,
      allows: policy
        ? {
            thisProvider: providerAllowed,
            providers: policy.allowedProviders.length,
            recipients: policy.allowedRecipients.length,
            assets: policy.allowedAssets.length,
            networks: policy.allowedNetworks.length,
            assetOptIn: policy.assetOptIn !== undefined,
          }
        : null,
      note: "Read-only summary. The policy is edited only by the owner (policy.json in the MCP home); no tool can change it.",
    };
  }
}

/** One journal record → its public view (no signed bytes, no claims, no MACs, no policy hash). */
function localPayment(p: PaymentRecord, chainPresent = false) {
  const s = publicStatus(p);
  return {
    paymentId: s.paymentId,
    purpose: p.intent.purpose,
    state: s.state,
    // Phase 0 vocabulary: mock | mock_pending | none | unlabeled. Only "mock" is a confirmed settlement.
    settlement: settlementLabel({ ...p, chainPresent }),
    amount: s.amount,
    asaId: s.asaId,
    network: s.network,
    txId: s.txId,
    reason: s.reason,
    submissionAttempts: p.submission.attempts,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    history: p.history.map((h) => ({ state: h.state, at: h.at })),
  };
}

function countBy(keys: readonly string[]): Record<string, number> {
  const m: Record<string, number> = {};
  for (const k of keys) m[k] = (m[k] ?? 0) + 1;
  return m;
}
