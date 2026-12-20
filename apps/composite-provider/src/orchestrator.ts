// Composite orchestration (Task 007.3). Drives the pure composition domain
// (packages/rental-domain/src/composition.ts) with real HTTP calls to component providers through
// the ORDINARY rental protocol, persisting every step in the composite's own store.
//
// Order of operations (spec §6.4, invariants B/N/K):
//   reserve:  customer hold (inner RentalService) → hold EVERY component → customer hold nested
//             inside the component holds (N3). Any refusal → customer hold cancelled, acquired
//             component holds released, no payment possible.
//   activate: preflight (re-observe every component hold) → customer payment claimed (hook,
//             recorded durably before settlement) → settled → pay each component (mock payer;
//             signed payment persisted BEFORE it is sent) → observe every component ACTIVE →
//             composite ACTIVE (B1). A failed component → REFUND_DUE with refund + release
//             obligations; the customer token is revoked.
//   access:   every forward re-observes every component; unknown backing fails closed (O1).
//   release:  composite ENDED → release obligation per component, retried until evidence.
//
// Outcome classification (C3-P2-4, client.ts classifyOutcome): a component reply is a success,
// a definitive_rejection (typed 4xx BEFORE any payment was signed) or unknown. Once a component
// payment is signed, every non-success is unknown: the component stays unresolved (paymentStatus
// "unknown"), is never re-signed or replaced, keeps its obligations, and is reconciled by
// re-observing the component rental and resending the SAME persisted payment.
// Acquisition deadline (C3-P2-2): persisted when ACQUIRING starts; on expiry → REFUND_DUE
// (C3-F2; unknown components keep their release obligations), with refund + release obligations; never ACTIVE.
// Manifest binding (C4-P2-1): every component quote (and a composite component's manifestId) is
// bound at reservation (component_links.bound_ref_hash / bound_manifest_id). It is re-discovered
// and compared immediately before the component is reserved, before a composite component is
// paid, and before access is granted (activation, every forward, every ACTIVE reconcile). Any
// change → explicit rejection (MANIFEST_CHANGED / QUOTE_CHANGED); unreachable → fail closed.
// State propagation (C4-P2-2): polling only. A composite component's GET /rentals/:id must carry
// the bound manifestId and a composite state consistent with the rental state; otherwise it is
// UNOBSERVABLE (access denied). An inner composite that has lost its backing (DEGRADED,
// REFUND_DUE, REFUND_PENDING, RECOVERY_REQUIRED, ...) counts as lost backing at this level.
// C3-F2: the customer refund and each component release are independent durable obligations;
// the refund proceeds without waiting for releases (RECOVERY_REQUIRED is legacy-only, see domain).
// C3-F1: a component observed ACTIVE (our payment) whose token reply was lost → rotate its token.
// Obligations are only closed with evidence (advanceObligation enforces it).
import {
  advanceObligation,
  type ComponentHolding,
  type ComponentObservation,
  type CompositeEvent,
  type CompositeRental,
  DomainError,
  isCompositeAccessValid,
  mergeObligations,
  openComposite,
  type RentalState,
  releaseObligation,
  routeDecision,
  transition,
} from "@payg/rental-domain";
import { type Clock, fail, type HttpResult, type Logger, ok, type RentalService } from "@payg/rental-server";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import type { CatalogEntry, Margins, Revalidation } from "./catalog.ts";
import { type ComponentQuoteVersion, DEFAULT_QUOTE_TTL_SEC, OP_SEPARATOR, quoteHash, revalidateComponent } from "./catalog.ts";
import { classifyOutcome, type ProtocolClient } from "./client.ts";
import type { ComponentPayer, RefundSettlement } from "./settlement.ts";
import type { CompositeStore, Link, Loaded } from "./store.ts";

/** Test-only fault injection: throwing here simulates a crash at that point. */
export type FaultHook = (point: FaultPoint, info: { rentalId: string; role?: string }) => void;
export type FaultPoint =
  | "after_component_reserved"
  | "after_component_payment_intent"
  | "after_component_paid"
  | "before_backing_observed"
  | "after_refund_intent";

export interface OrchestratorDeps {
  store: CompositeStore;
  inner: RentalService;
  client: ProtocolClient;
  payer: ComponentPayer;
  refunds: RefundSettlement;
  catalog: Map<string, CatalogEntry>;
  clock: Clock;
  log: Logger;
  margins: Margins;
  obsWindowSec: number;
  /** C3-P2-2: max seconds in ACQUIRING (default 120). */
  acquisitionDeadlineSec?: number;
  /** C4-F1: lifetime of a derived component quote (default 60). */
  quoteTtlSec?: number;
  faults?: FaultHook;
}

export const DEFAULT_ACQUISITION_DEADLINE_SEC = 120;

const RENTAL_STATES: readonly string[] = ["HELD", "SETTLING", "UNKNOWN", "ACTIVE", "ENDED", "EXPIRED"];
const DEFINITELY_GONE: readonly string[] = ["ENDED", "EXPIRED"];
/** Inner composite states in which its backing is definitively lost (C4-P2-2). */
const INNER_COMPOSITE_LOST: readonly string[] = [
  "DEGRADED",
  "REFUND_DUE",
  "REFUND_PENDING",
  "REFUNDED",
  "RECOVERY_REQUIRED",
  "REFUSED",
  "EXPIRED",
  "ENDED",
];

/** A component observation plus, for a composite component, the inner composite's state. */
export interface Seen {
  obs: ComponentObservation & { compositeState?: string };
  /** The inner composite reports that its own backing is definitively lost. */
  innerLost: boolean;
}
const REFUND_STATES: readonly string[] = ["REFUND_DUE", "REFUND_PENDING", "REFUNDED", "RECOVERY_REQUIRED"];

export class Orchestrator {
  /** Rentals whose component holds were re-observed in THIS process just before payment. */
  private readonly preflighted = new Map<string, number>();
  /** Per-rental serialization: one orchestration step at a time per composite rental. */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly d: OrchestratorDeps) {}

  /** Current time (injected clock), for callers that must agree with the orchestrator. */
  clockNow(): number {
    return this.now;
  }

  private get now() {
    return this.d.clock();
  }

  private serial<T>(rentalId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(rentalId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    this.locks.set(rentalId, tail);
    void tail.then(() => {
      if (this.locks.get(rentalId) === tail) this.locks.delete(rentalId);
    });
    return run;
  }

  /** Run `fn` serialized with every other orchestration step of this rental. */
  exclusive<T>(rentalId: string, fn: () => Promise<T>): Promise<T> {
    return this.serial(rentalId, fn);
  }

  private load(rentalId: string): Loaded {
    const l = this.d.store.get(rentalId);
    if (!l) throw new DomainError("UNKNOWN_COMPOSITE_RENTAL");
    return l;
  }

  entryOf(l: Loaded): CatalogEntry {
    const e = this.d.catalog.get(l.meta.resourceId);
    if (!e) throw new DomainError("UNKNOWN_COMPOSITE_RESOURCE");
    return e;
  }

  private apply(rec: CompositeRental, ev: CompositeEvent, label: string, detail?: object): CompositeRental {
    const next = transition(rec, ev, this.now);
    this.d.store.save(next, label, { from: rec.state, event: ev.type, ...detail });
    this.d.log.info(label, { rentalId: rec.rentalId, from: rec.state, to: next.state });
    return next;
  }

  private withObservations(rec: CompositeRental, obs: Map<string, ComponentObservation>): CompositeRental {
    return { ...rec, components: rec.components.map((c) => (obs.has(c.key) ? { ...c, observed: obs.get(c.key)! } : c)) };
  }

  private patchHolding(rec: CompositeRental, key: string, patch: Partial<ComponentHolding>): CompositeRental {
    return { ...rec, components: rec.components.map((c) => (c.key === key ? { ...c, ...patch } : c)) };
  }

  /** Fresh observation of one component rental through the ordinary protocol (GET /rentals/:id). */
  async observe(link: Link): Promise<ComponentObservation> {
    return (await this.observeEx(link)).obs;
  }

  /**
   * C4-P2-2: for a composite component the view must carry the bound manifestId and a composite
   * state consistent with the rental state; otherwise UNOBSERVABLE (fail closed). The raw rental
   * state is kept otherwise, so release evidence (ENDED/EXPIRED) is never invented.
   */
  async observeEx(link: Link): Promise<Seen> {
    const unobservable = (compositeState?: string): Seen["obs"] => ({
      state: "UNOBSERVABLE",
      holdUntil: null,
      exclusiveUntil: null,
      at: this.now,
      ...(compositeState ? { compositeState } : {}),
    });
    if (!link.componentRentalId) return { obs: unobservable(), innerLost: false };
    const r = await this.d.client.view(link.providerUrl, link.componentRentalId, link.renterKey);
    if (r.status !== 200 || !RENTAL_STATES.includes(r.body?.state)) return { obs: unobservable(), innerLost: false };
    const obs: Seen["obs"] = {
      state: r.body.state as RentalState,
      holdUntil: typeof r.body.holdUntil === "number" ? r.body.holdUntil : null,
      exclusiveUntil: typeof r.body.exclusiveUntil === "number" ? r.body.exclusiveUntil : null,
      at: this.now,
    };
    if (!link.boundManifestId) return { obs, innerLost: false };
    const comp = r.body.composite;
    if (!comp || typeof comp !== "object" || comp.manifestId !== link.boundManifestId || typeof comp.state !== "string") {
      this.d.store.event(link.rentalId, "component.binding_unverified", { role: link.role, reason: "view_manifest_mismatch" });
      return { obs: unobservable(), innerLost: false };
    }
    // C4-F1: the inner rental must also carry the bound MATERIAL manifest hash (when both know it).
    if (link.boundNestedManifestHash && typeof comp.manifestHash === "string" && comp.manifestHash !== link.boundNestedManifestHash) {
      this.d.store.event(link.rentalId, "component.binding_unverified", { role: link.role, reason: "view_manifest_hash_mismatch" });
      return { obs: unobservable(), innerLost: false };
    }
    const innerLost = INNER_COMPOSITE_LOST.includes(comp.state);
    // The inner rental may still read ACTIVE while its composite is not (e.g. DEGRADED): not usable.
    if (obs.state === "ACTIVE" && comp.state !== "ACTIVE") return { obs: unobservable(comp.state), innerLost };
    return { obs: { ...obs, compositeState: comp.state }, innerLost };
  }

  private async observeAll(l: Loaded): Promise<Map<string, ComponentObservation>> {
    const out = new Map<string, ComponentObservation>();
    for (const [k, v] of await this.observeAllEx(l)) out.set(k, v.obs);
    return out;
  }

  private async observeAllEx(l: Loaded): Promise<Map<string, Seen>> {
    const out = new Map<string, Seen>();
    for (const link of l.links) out.set(link.key, await this.observeEx(link));
    return out;
  }

  /**
   * C4-P2-1: re-discover one component and compare it with the quote / manifest bound at
   * reservation. Records the outcome; callers decide (changed → reject, UNREACHABLE → fail closed).
   */
  private async checkBinding(l: Loaded, link: Link): Promise<Revalidation> {
    const comp = this.d.catalog.get(l.meta.resourceId)?.components.find((c) => c.key === link.key);
    // Legacy rows (before C4-P2-1) were bound to the catalogue entry they were created from.
    const refHash = link.boundRefHash ?? (comp ? quoteHash(comp.ref) : null);
    const bound = link.boundRefHash ? link.boundManifestId : (comp?.ref.declared.manifestId ?? null);
    if (!refHash) return { ok: false, reason: "QUOTE_CHANGED", detail: "no bound quote" };
    const q = link.boundQuote ? (JSON.parse(link.boundQuote) as ComponentQuoteVersion) : null;
    // C4-F1: before the component rental exists the price is still open ("pre"); afterwards it is
    // fixed by that rental and only the material identity is re-validated ("post").
    const phase = link.componentRentalId ? "post" : "pre";
    const v = await revalidateComponent(
      this.d.client,
      link,
      {
        refHash,
        manifestId: bound,
        materialHash: link.boundRefHash ? link.boundMaterialHash : null,
        amount: q ? link.amount : undefined,
        asset: q?.asset ?? null,
      },
      this.d.margins,
      { now: this.now, phase, ttlSec: this.d.quoteTtlSec ?? DEFAULT_QUOTE_TTL_SEC },
    );
    if (v.ok && v.fresh && phase === "pre" && q && v.fresh.quote.quoteHash !== q.quoteHash) {
      // Harmless quote update (same material identity, same price, valid): re-bind the fresh terms.
      this.d.store.updateLink(l.meta.rentalId, link.key, {
        boundRefHash: v.fresh.refHash,
        boundManifestId: v.fresh.manifestId,
        boundQuote: JSON.stringify(v.fresh.quote),
      });
      this.d.store.event(l.meta.rentalId, "component.quote_refreshed", {
        role: link.role,
        previousQuoteHash: q.quoteHash,
        quoteHash: v.fresh.quote.quoteHash,
        quoteId: v.fresh.quote.quoteId,
        amount: v.fresh.quote.amount,
        expiresAt: v.fresh.quote.expiresAt,
      });
    }
    if (!v.ok)
      this.d.store.event(l.meta.rentalId, v.reason === "UNREACHABLE" ? "component.binding_unverified" : "component.binding_rejected", {
        role: link.role,
        reason: v.reason,
        detail: v.detail,
        boundManifestId: bound,
      });
    return v;
  }

  /** Composite components (bound manifestId) re-validated; first failure wins. */
  private async checkCompositeBindings(l: Loaded): Promise<{ changed: Link[]; unverified: Link[] }> {
    const changed: Link[] = [];
    const unverified: Link[] = [];
    for (const link of l.links) {
      if (!link.boundManifestId || !link.componentRentalId) continue;
      const v = await this.checkBinding(l, link);
      if (!v.ok) (v.reason === "UNREACHABLE" ? unverified : changed).push(link);
    }
    return { changed, unverified };
  }

  /** ACTIVE → DEGRADED → REFUND_DUE: customer access ends, refund + release obligations recorded. */
  private async degradeActive(rentalId: string, rec: CompositeRental, lost: Link[], label: string): Promise<CompositeRental> {
    rec = this.apply(rec, { type: "COMPONENT_NOT_ACTIVE", key: lost[0].key }, label, { lost: lost.map((x) => x.role) });
    rec = this.apply(rec, { type: "REFUND_OWED" }, "composite.refund_owed");
    this.endCustomerAccess(rentalId);
    await this.runObligationsUnlocked(rentalId);
    return this.load(rentalId).rec;
  }

  // ------------------------------------------------------------------ reserve
  /** Acquire every component hold, then open the composite (HELD or REFUSED). Idempotent. */
  open(rentalId: string): Promise<CompositeRental> {
    return this.serial(rentalId, () => this.openUnlocked(rentalId));
  }

  private async openUnlocked(rentalId: string): Promise<CompositeRental> {
    let l = this.load(rentalId);
    if (l.meta.phase === "open") return l.rec;
    const refused: string[] = [];
    const obs = new Map<string, ComponentObservation>();
    // C4-P2-1: immediately before reserving, every not-yet-attempted component is re-discovered
    // and compared with the quote/manifest bound at reservation. Any change (or no answer) →
    // nothing is reserved; the reservation is refused with an explicit reason.
    const evs = this.d.store.events(rentalId);
    const attemptedUnknown = (role: string) => evs.some((e) => e.event === "component.reserve_unknown" && e.detail?.role === role);
    const fresh = l.links.filter((x) => !x.componentRentalId && !attemptedUnknown(x.role));
    let bindingFailed = false;
    for (const link of fresh) {
      const v = await this.checkBinding(l, link);
      if (!v.ok) {
        bindingFailed = true;
        break;
      }
    }
    for (const link of l.links) {
      if (link.componentRentalId) {
        obs.set(link.key, await this.observe(link));
        continue;
      }
      if (bindingFailed) {
        // Never attempted → definitively no component rental. An earlier unknown attempt keeps its
        // release obligation (runObligations replays the same idempotent reserve to find it).
        if (fresh.includes(link)) refused.push(link.key);
        continue;
      }
      // Same idempotencyKey + renterKey on every attempt: a replay returns the same component rental.
      const r = await this.d.client.reserve(link.providerUrl, link.renterKey, {
        resourceId: link.resourceId,
        durationSec: link.durationSec,
        payer: this.d.payer.payer,
        idempotencyKey: link.idempotencyKey,
      });
      if ((r.status === 201 || r.status === 200) && typeof r.body?.rentalId === "string") {
        this.d.store.updateLink(rentalId, link.key, { componentRentalId: r.body.rentalId });
        this.d.store.event(rentalId, "component.held", {
          role: link.role,
          componentRentalId: r.body.rentalId,
          holdUntil: r.body.holdUntil,
        });
        // C4-F1: the hold must match the commitment: never a higher price, never another material
        // manifest. A mismatch leaves the hold unusable (→ REFUSED, release obligation kept).
        const mismatch = this.reservedMismatch(rentalId, link, r.body);
        obs.set(
          link.key,
          mismatch
            ? { state: "UNOBSERVABLE", holdUntil: null, exclusiveUntil: null, at: this.now }
            : {
                state: r.body.state,
                holdUntil: typeof r.body.holdUntil === "number" ? r.body.holdUntil : null,
                exclusiveUntil: null,
                at: this.now,
              },
        );
        this.d.faults?.("after_component_reserved", { rentalId, role: link.role });
      } else {
        // No payment is involved in a reserve. A definitive rejection means no component rental
        // exists. An unknown outcome may have created one: it is NOT marked refused, so its release
        // obligation is kept and runObligations replays the same idempotent reserve to find it.
        const outcome = classifyOutcome(r, { success: [200, 201], paymentSigned: false });
        if (outcome === "definitive_rejection") refused.push(link.key);
        this.d.store.event(rentalId, outcome === "definitive_rejection" ? "component.refused" : "component.reserve_unknown", {
          role: link.role,
          status: r.status,
          error: r.body?.error ?? null,
          classification: outcome,
        });
      }
    }
    l = this.load(rentalId);
    const customer = this.d.inner.peek(rentalId);
    const customerHeld = customer?.state === "HELD";
    const base = {
      rentalId,
      manifestId: l.rec.manifestId,
      price: l.rec.price,
      components: l.rec.components.map((c) => {
        const link = l.links.find((x) => x.key === c.key)!;
        return { ...c, rentalId: link.componentRentalId, observed: customerHeld ? (obs.get(c.key) ?? null) : null };
      }),
    };
    // An unknown reserve outcome refuses the composite too (fail closed), but keeps its release obligation.
    const rec = openComposite(base, { refusedKeys: refused }, this.now, this.d.margins);
    if (rec.state === "HELD") {
      const holdUntil = this.d.inner.clampHold(rentalId, rec.holdUntil!);
      this.d.store.save(rec, "composite.held", { holdUntil: rec.holdUntil, customerHoldUntil: holdUntil }, "open");
    } else {
      this.d.inner.cancelHeld(rentalId);
      this.d.store.save(
        rec,
        "composite.refused",
        { refused: l.links.filter((x) => refused.includes(x.key)).map((x) => x.role), customerHeld },
        "open",
      );
      await this.runObligationsUnlocked(rentalId);
    }
    return this.load(rentalId).rec;
  }

  /**
   * C4-F1: compare a component's reserve reply with the commitment. A higher amount than
   * committed, or (composite component) another MATERIAL manifest hash → rejected. A new
   * manifestId with the same material hash (harmless nested quote update) is re-bound, so the
   * fail-closed view check (C4-P2-2) keeps matching the component rental.
   */
  private reservedMismatch(rentalId: string, link: Link, body: any): string | null {
    let reason: string | null = null;
    let detail = "";
    if (typeof body?.amount === "string" && /^[0-9]{1,19}$/.test(body.amount) && BigInt(body.amount) > BigInt(link.amount)) {
      reason = "QUOTE_CHANGED";
      detail = `component hold priced above the commitment (${link.amount} → ${body.amount})`;
    }
    const comp = body?.composite;
    if (!reason && link.boundNestedManifestHash && comp && typeof comp === "object") {
      if (typeof comp.manifestHash === "string" && comp.manifestHash !== link.boundNestedManifestHash) {
        reason = "MANIFEST_CHANGED";
        detail = "component hold bound to another material manifest";
      } else if (
        comp.manifestHash === link.boundNestedManifestHash &&
        typeof comp.manifestId === "string" &&
        comp.manifestId !== link.boundManifestId
      ) {
        this.d.store.updateLink(rentalId, link.key, { boundManifestId: comp.manifestId });
        this.d.store.event(rentalId, "component.manifest_version_rebound", {
          role: link.role,
          previousManifestId: link.boundManifestId,
          manifestId: comp.manifestId,
          manifestHash: comp.manifestHash,
        });
      }
    }
    if (!reason) return null;
    this.d.store.event(rentalId, "component.binding_rejected", { role: link.role, reason, detail, boundManifestId: link.boundManifestId });
    return reason;
  }

  // ------------------------------------------------------------------ activation
  /** Re-observe every component hold right before customer payment. False = refused, nothing paid. */
  preflight(rentalId: string): Promise<boolean> {
    return this.serial(rentalId, async () => {
      const l = this.load(rentalId);
      if (l.rec.state !== "HELD") return false;
      // C4-F1: the customer rental must be priced exactly at the committed price.
      const commitment = this.d.store.commitment(rentalId);
      if (commitment && this.d.inner.peek(rentalId)?.amount !== commitment.price) {
        this.d.store.event(rentalId, "reservation.price_mismatch", { committed: commitment.price });
        return false;
      }
      const obs = await this.observeAll(l);
      const rec = this.withObservations(l.rec, obs);
      const valid = rec.components.every(
        (c) => c.observed?.state === "HELD" && c.observed.holdUntil !== null && c.observed.holdUntil > this.now,
      );
      if (valid && rec.holdUntil !== null && this.now < rec.holdUntil) {
        this.d.store.save(rec, "composite.preflight_ok");
        this.preflighted.set(rentalId, this.now);
        return true;
      }
      this.apply(rec, { type: "HOLD_LAPSED" }, "composite.preflight_failed", {
        lost: l.links.filter((x) => obs.get(x.key)?.state !== "HELD").map((x) => x.role),
      });
      this.d.inner.cancelHeld(rentalId);
      await this.runObligationsUnlocked(rentalId);
      return false;
    });
  }

  /**
   * RentalService hook, inside the customer payment claim transaction and BEFORE settlement:
   * the composite records the customer txid durably (HELD → SETTLING) or refuses the payment.
   */
  onActivationClaim(rentalId: string, txId: string): HttpResult | null {
    const l = this.d.store.get(rentalId);
    if (!l) return null; // not a composite rental (cannot happen: every catalogue entry is composite)
    const at = this.preflighted.get(rentalId);
    const preflightPassed = at !== undefined && this.now - at <= this.d.obsWindowSec;
    const holdsValid = l.rec.components.every(
      (c) => c.observed?.state === "HELD" && c.observed.holdUntil !== null && c.observed.holdUntil > this.now,
    );
    if (l.rec.state !== "HELD" || !preflightPassed || !holdsValid)
      return fail(409, "COMPONENT_UNAVAILABLE", "backing holds are not verified; payment not accepted");
    // C4-F1: the customer pays exactly the committed price, never more.
    const commitment = this.d.store.commitment(rentalId);
    // (The customer rental amount itself is checked in preflight, outside this transaction.)
    if (commitment && l.rec.price !== commitment.price)
      return fail(409, "QUOTE_CHANGED", "the reservation price differs from the committed price; payment not accepted");
    try {
      this.apply(l.rec, { type: "CUSTOMER_PAYMENT_VERIFIED", txId, preflightPassed, holdsValid }, "customer.payment_claimed", {
        txId,
        commitmentHash: commitment?.commitmentHash ?? null,
        manifestHash: commitment?.manifestHash ?? null,
      });
    } catch (e) {
      return fail(409, "COMPONENT_UNAVAILABLE", e instanceof DomainError ? e.code : "refused");
    }
    this.preflighted.delete(rentalId);
    return null;
  }

  /** Bring the composite in line with the customer payment outcome, then acquire backing. */
  advance(rentalId: string): Promise<CompositeRental> {
    return this.serial(rentalId, () => this.advanceUnlocked(rentalId));
  }

  private async advanceUnlocked(rentalId: string): Promise<CompositeRental> {
    let l = this.load(rentalId);
    if (l.meta.phase === "opening") {
      await this.openUnlocked(rentalId);
      l = this.load(rentalId);
    }
    let rec = l.rec;
    const customer = this.d.inner.peek(rentalId);
    const paid = customer?.activationPayment && ["confirmed", "refund_due", "refunded"].includes(customer.activationPayment.status);

    switch (rec.state) {
      case "HELD":
        if (customer?.state !== "HELD" || (rec.holdUntil !== null && this.now >= rec.holdUntil)) {
          rec = this.apply(rec, { type: "HOLD_LAPSED" }, "composite.hold_lapsed");
          this.d.inner.cancelHeld(rentalId);
        }
        break;
      case "SETTLING":
      case "UNKNOWN":
        if (customer?.state === "ACTIVE") {
          const obs = await this.observeAll(l);
          rec = this.withObservations(rec, obs);
          const holdsValid = rec.components.every((c) => c.observed?.state === "HELD");
          rec = this.apply(rec, { type: "CUSTOMER_PAYMENT_CONFIRMED", holdsValid }, "customer.payment_confirmed", {
            txId: rec.customerPaymentTxId,
          });
          if (rec.state === "REFUND_DUE") this.endCustomerAccess(rentalId);
        } else if (customer?.state === "SETTLING" || customer?.state === "UNKNOWN") {
          if (rec.state === "SETTLING") rec = this.apply(rec, { type: "SETTLE_UNKNOWN" }, "customer.payment_unknown");
        } else if (paid) {
          // Confirmed only after the customer hold expired: refund owed, never acquired (spec §8 item 5).
          rec = this.apply(rec, { type: "CUSTOMER_PAYMENT_CONFIRMED", holdsValid: false }, "customer.payment_confirmed_late");
        } else if (rec.state === "SETTLING") {
          rec = this.apply(rec, { type: "SETTLE_FAILED" }, "customer.payment_failed");
          if (customer?.state !== "HELD" || (rec.holdUntil !== null && this.now >= rec.holdUntil)) {
            rec = this.apply(rec, { type: "HOLD_LAPSED" }, "composite.hold_lapsed");
            this.d.inner.cancelHeld(rentalId);
          }
        } else {
          rec = this.apply(rec, { type: "CUSTOMER_PAYMENT_ABSENT" }, "customer.payment_absent");
          this.d.inner.cancelHeld(rentalId);
        }
        break;
      case "ACTIVE":
        if (customer && DEFINITELY_GONE.includes(customer.state)) {
          rec = this.apply(rec, { type: customer.endReason === "released" ? "RELEASED" : "EXPIRED" }, "composite.ended");
        } else if (rec.exclusiveUntil !== null && this.now >= rec.exclusiveUntil) {
          rec = this.apply(rec, { type: "EXPIRED" }, "composite.ended");
          this.d.inner.releaseInternal(rentalId);
        } else {
          // C4-P2-2 polling: each reconcile re-observes the backing of an ACTIVE composite, so a
          // loss below (including an inner composite's REFUND_DUE / RECOVERY_REQUIRED) is
          // reflected here within one reconcile interval even without customer traffic.
          const seenAll = await this.observeAllEx(l);
          rec = this.withObservations(rec, new Map([...seenAll].map(([k, v]) => [k, v.obs] as const)));
          const lost = l.links.filter(
            (x) => DEFINITELY_GONE.includes(seenAll.get(x.key)?.obs.state ?? "") || seenAll.get(x.key)?.innerLost,
          );
          const binding = lost.length > 0 ? { changed: [] as Link[] } : await this.checkCompositeBindings(l);
          if (lost.length > 0) rec = await this.degradeActive(rentalId, rec, lost, "composite.degraded");
          else if (binding.changed.length > 0)
            rec = await this.degradeActive(rentalId, rec, binding.changed, "composite.degraded_manifest_changed");
          else this.d.store.save(rec);
        }
        break;
      case "DEGRADED":
        rec = this.apply(rec, { type: "REFUND_OWED" }, "composite.refund_owed");
        this.endCustomerAccess(rentalId);
        break;
    }
    if (rec.state === "ACQUIRING") {
      // Persisted once; a restart keeps the original deadline (C3-P2-2).
      this.d.store.ensureAcquireDeadline(rentalId, this.now + (this.d.acquisitionDeadlineSec ?? DEFAULT_ACQUISITION_DEADLINE_SEC));
      rec = await this.acquireUnlocked(rentalId);
    }
    await this.runObligationsUnlocked(rentalId);
    return this.load(rentalId).rec;
  }

  /** Amount a component's 402 asks from us for `payTo` (null when absent or unreadable). */
  private challengedAmount(header: string, payTo: string): bigint | null {
    try {
      const pr = decodePaymentRequiredHeader(header);
      const a = pr.accepts.find((x) => x.payTo === payTo);
      return a && /^[0-9]{1,19}$/.test(String(a.amount)) ? BigInt(a.amount) : null;
    } catch {
      return null;
    }
  }

  /** Customer access ends (token revoked) whenever backing is lost or refunded. */
  private endCustomerAccess(rentalId: string) {
    this.d.inner.releaseInternal(rentalId);
    this.d.store.dropPendingToken(rentalId);
  }

  private deadlinePassed(rentalId: string): boolean {
    const d = this.d.store.acquireDeadline(rentalId);
    return d !== null && this.now >= d;
  }

  /** C3-P2-2: deadline expired. Never ACTIVE; obligations recorded; unknown stays unresolved. */
  private deadlineExpired(rec: CompositeRental): CompositeRental {
    const l = this.load(rec.rentalId);
    const unresolved = rec.components.filter((c) => c.paymentStatus === "settling" || c.paymentStatus === "unknown");
    const next = this.apply(rec, { type: "ACQUISITION_DEADLINE", unresolved: unresolved.length > 0 }, "composite.acquisition_deadline", {
      deadline: this.d.store.acquireDeadline(rec.rentalId),
      unresolved: l.links.filter((x) => unresolved.some((c) => c.key === x.key)).map((x) => x.role),
    });
    this.endCustomerAccess(rec.rentalId);
    return next;
  }

  /** Pay every component (mock payer) and verify ACTIVE backing. Resumable after a crash. */
  private async acquireUnlocked(rentalId: string): Promise<CompositeRental> {
    let l = this.load(rentalId);
    let rec = l.rec;
    if (this.deadlinePassed(rentalId)) return this.deadlineExpired(rec);
    const failed: string[] = [];
    for (const link0 of l.links) {
      if (failed.length > 0) break; // stop paying once any component failed; the rest are released
      const h = rec.components.find((c) => c.key === link0.key)!;
      if (h.paymentStatus === "confirmed") continue;
      if (h.paymentStatus === "failed") {
        failed.push(link0.key);
        continue;
      }
      let link = this.load(rentalId).links.find((x) => x.key === link0.key)!;
      if (!link.paymentHeader && rec.components.some((c) => c.paymentStatus === "unknown" || c.paymentStatus === "settling")) {
        // Never sign a NEW component payment while another component's outcome is unresolved.
        this.d.store.event(rentalId, "component.payment_deferred", { role: link.role, reason: "another_component_unresolved" });
        continue;
      }
      if (!link.paymentHeader && link.boundManifestId) {
        // C4-P2-1: a composite component is re-bound before anything is signed for it.
        const v = await this.checkBinding(l, link);
        if (!v.ok && v.reason === "UNREACHABLE") continue; // nothing signed; retry (bounded by the deadline)
        if (!v.ok) {
          rec = this.patchHolding(rec, link.key, { paymentStatus: "failed" });
          this.d.store.save(rec, "component.payment_refused", {
            role: link.role,
            reason: v.reason,
            classification: "definitive_rejection",
          });
          failed.push(link.key);
          continue;
        }
      }
      if (!link.paymentHeader) {
        const r402 = await this.d.client.activate(link.providerUrl, link.componentRentalId!, link.renterKey);
        const pr = r402.headers?.get("PAYMENT-REQUIRED");
        if (r402.status !== 402 || !pr) {
          // Nothing signed yet: only an explicit typed rejection is definitive.
          const outcome = classifyOutcome(r402, { success: [], paymentSigned: false });
          if (outcome === "unknown") {
            this.d.store.event(rentalId, "component.prepay_unknown", { role: link.role, status: r402.status, classification: outcome });
            continue; // nothing signed: retry later (bounded by the acquisition deadline)
          }
          rec = this.patchHolding(rec, link.key, { paymentStatus: "failed" });
          this.d.store.save(rec, "component.payment_refused", {
            role: link.role,
            status: r402.status,
            error: r402.body?.error ?? null,
            classification: outcome,
          });
          failed.push(link.key);
          continue;
        }
        // C4-F1: after customer payment the committed component price is a ceiling. A challenge
        // above it is never paid (→ compensation / refund). A lower one is paid as asked; the
        // customer price stays the committed price.
        const asked = this.challengedAmount(pr, link.payTo);
        if (asked !== null && asked > BigInt(link.amount)) {
          rec = this.patchHolding(rec, link.key, { paymentStatus: "failed" });
          this.d.store.save(rec, "component.payment_refused", {
            role: link.role,
            reason: "PRICE_ABOVE_COMMITMENT",
            committed: link.amount,
            requested: asked.toString(),
            classification: "definitive_rejection",
          });
          failed.push(link.key);
          continue;
        }
        const payAmount = asked !== null && asked < BigInt(link.amount) ? asked.toString() : link.amount;
        if (payAmount !== link.amount)
          this.d.store.event(rentalId, "component.price_below_commitment", { role: link.role, committed: link.amount, paid: payAmount });
        let intent: { header: string; txId: string };
        try {
          intent = await this.d.payer.pay(pr, { payTo: link.payTo, amount: payAmount });
        } catch (e) {
          // The payer refused to sign (e.g. quote mismatch): nothing was signed, definitive.
          rec = this.patchHolding(rec, link.key, { paymentStatus: "failed" });
          this.d.store.save(rec, "component.payment_refused", {
            role: link.role,
            reason: (e as Error).message.slice(0, 120),
            classification: "definitive_rejection",
          });
          failed.push(link.key);
          continue;
        }
        // Durable intent BEFORE sending: a crash after this point resends the SAME signed payment.
        this.d.store.tx(() => {
          this.d.store.updateLink(rentalId, link.key, { paymentHeader: intent.header, paymentTxId: intent.txId });
          rec = this.patchHolding(rec, link.key, { paymentRef: intent.txId, paymentStatus: "settling" });
          this.d.store.db
            .prepare("UPDATE composite_rentals SET record_json = ?, state = ?, updated_at = ? WHERE rental_id = ?")
            .run(JSON.stringify(rec), rec.state, this.now, rentalId);
          this.d.store.event(rentalId, "component.payment_intent", {
            role: link.role,
            txId: intent.txId,
            amount: payAmount,
            committed: link.amount,
          });
        });
        this.d.faults?.("after_component_payment_intent", { rentalId, role: link.role });
        link = this.load(rentalId).links.find((x) => x.key === link0.key)!;
      } else if (h.paymentStatus === "unknown") {
        // C3-P2-4 reconciliation: provider evidence first (re-observe the component rental).
        const ex = await this.observeEx(link);
        const seen = ex.obs;
        rec = this.withObservations(rec, new Map([[link.key, seen]]));
        if (DEFINITELY_GONE.includes(seen.state) || ex.innerLost) {
          // The component rental ended without becoming our backing: the composite cannot be
          // backed. The payment outcome stays recorded as unknown; release + refund obligations follow.
          this.d.store.save(rec, "component.lost_while_unknown", { role: link.role, txId: link.paymentTxId, observed: seen.state });
          failed.push(link.key);
          continue;
        }
        if (seen.state === "ACTIVE" && link.accessToken) {
          rec = this.patchHolding(rec, link.key, { paymentStatus: "confirmed" });
          this.d.store.save(rec, "component.reconciled", { role: link.role, txId: link.paymentTxId, evidence: "observed:ACTIVE" });
          continue;
        }
        if (seen.state === "ACTIVE") {
          // C3-F1: ACTIVE under our renterKey with our (single, persisted) payment, but the
          // activation reply carrying the token was lost. Recover the token through the
          // protocol's rotate operation (the provider itself checks ACTIVE + payment confirmed).
          // Never re-signs and never resends a payment. Failure: retried on the next reconcile.
          if (await this.recoverComponentToken(rentalId, link)) {
            rec = this.patchHolding(rec, link.key, { paymentStatus: "confirmed" });
            this.d.store.save(rec, "component.reconciled", {
              role: link.role,
              txId: link.paymentTxId,
              evidence: "observed:ACTIVE+token_rotated",
            });
          } else this.d.store.save(rec);
          continue;
        }
        if (seen.state !== "HELD") {
          this.d.store.save(rec, "component.still_unknown", { role: link.role, txId: link.paymentTxId, observed: seen.state });
          continue; // SETTLING / UNKNOWN / UNOBSERVABLE: wait, never re-sign
        }
        // HELD (payment not applied yet): resend the SAME signed payment.
      }
      const res = await this.d.client.activate(link.providerUrl, link.componentRentalId!, link.renterKey, link.paymentHeader!);
      const outcome = classifyOutcome(res, { success: [200], paymentSigned: true });
      if (outcome === "success") {
        if (typeof res.body?.accessToken === "string") this.d.store.updateLink(rentalId, link.key, { accessToken: res.body.accessToken });
        rec = this.patchHolding(rec, link.key, { paymentStatus: "confirmed" });
        this.d.store.save(rec, "component.paid", {
          role: link.role,
          txId: link.paymentTxId,
          tokenReceived: typeof res.body?.accessToken === "string",
        });
      } else {
        // Signed payment + any non-success (202, lost response, 4xx, 5xx) = UNKNOWN, never failed.
        rec = this.patchHolding(rec, link.key, { paymentStatus: "unknown" });
        this.d.store.save(rec, "component.payment_unknown", {
          role: link.role,
          txId: link.paymentTxId,
          status: res.status,
          error: typeof res.body?.error === "string" ? res.body.error : null,
          classification: outcome,
        });
      }
      this.d.faults?.("after_component_paid", { rentalId, role: link.role });
    }
    if (failed.length > 0) return this.componentFailed(rec, failed);
    if (rec.components.some((c) => c.paymentStatus !== "confirmed")) {
      if (this.deadlinePassed(rentalId)) return this.deadlineExpired(rec);
      return rec; // stays ACQUIRING; reconciler resumes
    }
    l = this.load(rentalId);
    let tokenless = l.links.filter((x) => !x.accessToken);
    if (tokenless.length > 0) {
      // C3-F1: paid (confirmed) but the token never arrived: recover it, never pay again.
      for (const x of tokenless) await this.recoverComponentToken(rentalId, x);
      l = this.load(rentalId);
      tokenless = l.links.filter((x) => !x.accessToken);
    }
    if (tokenless.length > 0) {
      // Paid but no component token (lost response): cannot operate; never ACTIVE without it.
      this.d.store.event(rentalId, "component.token_missing", { roles: tokenless.map((x) => x.role) });
      if (this.deadlinePassed(rentalId)) return this.deadlineExpired(rec);
      return rec;
    }

    this.d.faults?.("before_backing_observed", { rentalId });
    const seenAll = await this.observeAllEx(l);
    const obs = new Map([...seenAll].map(([k, v]) => [k, v.obs] as const));
    rec = this.withObservations(rec, obs);
    const gone = l.links.filter((x) => {
      const s = obs.get(x.key)?.state;
      if (seenAll.get(x.key)?.innerLost) return true;
      return s !== undefined && s !== "ACTIVE" && s !== "UNOBSERVABLE" && s !== "SETTLING" && s !== "UNKNOWN";
    });
    if (gone.length > 0)
      return this.componentFailed(
        rec,
        gone.map((x) => x.key),
      );
    // C4-P2-1: composite components re-bound right before access is granted.
    const binding = await this.checkCompositeBindings(l);
    if (binding.changed.length > 0)
      return this.componentFailed(
        rec,
        binding.changed.map((x) => x.key),
      );
    if (binding.unverified.length > 0) {
      this.d.store.save(rec, "composite.backing_unverified", { reason: "binding_unverified" });
      if (this.deadlinePassed(rentalId)) return this.deadlineExpired(rec);
      return rec;
    }
    if (this.deadlinePassed(rentalId)) return this.deadlineExpired(rec);
    try {
      return this.apply(
        rec,
        { type: "BACKING_OBSERVED", obsWindow: this.d.obsWindowSec, margins: this.d.margins, durationSec: l.meta.durationSec },
        "composite.active",
      );
    } catch (e) {
      if (e instanceof DomainError && e.code === "DURATION_NOT_BACKED") return this.componentFailed(rec, [rec.components[0].key]);
      this.d.store.save(rec, "composite.backing_unverified", { reason: e instanceof DomainError ? e.code : "error" });
      return rec; // unobservable: stay ACQUIRING, never ACTIVE without verified backing
    }
  }

  /**
   * C3-F1 token recovery for one component (primitive or nested composite: same protocol).
   * Only for a component rental of ours that we have paid (persisted payment txId). The new token
   * is sealed at rest (SecretBox via updateLink) and never logged. Returns true on success.
   */
  private async recoverComponentToken(rentalId: string, link: Link): Promise<boolean> {
    if (!link.componentRentalId || !link.paymentTxId) return false;
    const r = await this.d.client.rotateAccessToken(link.providerUrl, link.componentRentalId, link.renterKey);
    if (r.status === 200 && typeof r.body?.accessToken === "string" && r.body.accessToken.length > 0) {
      this.d.store.updateLink(rentalId, link.key, { accessToken: r.body.accessToken });
      this.d.store.event(rentalId, "component.token_recovered", { role: link.role, txId: link.paymentTxId });
      return true;
    }
    this.d.store.event(rentalId, "component.token_recovery_failed", {
      role: link.role,
      status: r.status,
      error: typeof r.body?.error === "string" ? r.body.error : null,
    });
    return false;
  }

  private componentFailed(rec: CompositeRental, keys: string[]): CompositeRental {
    let next = this.apply(rec, { type: "COMPONENT_FAILED", key: keys[0] }, "composite.component_failed", { failed: keys.length });
    // Fail closed: a failed component with a rental of ours is released too (its payment may still land).
    const extra = keys.filter((k) => next.components.find((c) => c.key === k)?.rentalId).map(releaseObligation);
    next = { ...next, obligations: mergeObligations(next.obligations, extra) };
    this.d.store.save(next);
    this.endCustomerAccess(rec.rentalId);
    return next;
  }

  // ------------------------------------------------------------------ access
  /**
   * Re-observe every component, degrade on definitive loss, then decide. Never forwards on
   * unknown or stale backing (fail closed).
   */
  forward(rentalId: string, operation: string): Promise<HttpResult> {
    return this.serial(rentalId, async () => {
      const l = this.load(rentalId);
      const entry = this.entryOf(l);
      const i = operation.indexOf(OP_SEPARATOR);
      const role = i > 0 ? operation.slice(0, i) : "";
      const op = i > 0 ? operation.slice(i + 1) : "";
      const comp = entry.components.find((c) => c.role === role);
      if (!comp?.operations.includes(op)) return fail(422, "UNSUPPORTED_OPERATION");
      if (l.rec.state !== "ACTIVE") return fail(403, "RENTAL_NOT_ACTIVE");

      // Stale state never grants access: every component (inner composites included) is
      // re-observed, and every composite component re-bound, on EVERY forward (C4-P2-2).
      const seenAll = await this.observeAllEx(l);
      const obs = new Map([...seenAll].map(([k, v]) => [k, v.obs] as const));
      const rec = this.withObservations(l.rec, obs);
      const lost = l.links.filter((x) => DEFINITELY_GONE.includes(obs.get(x.key)?.state ?? "") || seenAll.get(x.key)?.innerLost);
      if (lost.length > 0) {
        await this.degradeActive(rentalId, rec, lost, "composite.degraded");
        return fail(403, "COMPONENT_NOT_ACTIVE", "a backing rental is no longer active; refund owed");
      }
      const binding = await this.checkCompositeBindings(l);
      if (binding.changed.length > 0) {
        await this.degradeActive(rentalId, rec, binding.changed, "composite.degraded_manifest_changed");
        return fail(403, "MANIFEST_CHANGED", "a composite component no longer serves the bound manifest; refund owed");
      }
      if (binding.unverified.length > 0) {
        this.d.store.save(rec);
        this.d.store.event(rentalId, "access.denied", { reason: "binding_unverified", role });
        return fail(503, "BACKING_UNVERIFIED", "backing could not be verified right now; access denied");
      }
      this.d.store.save(rec);
      const access = isCompositeAccessValid(rec, this.now, this.d.obsWindowSec);
      if (!access.ok) {
        this.d.store.event(rentalId, "access.denied", { reason: access.reason, role });
        return fail(503, "BACKING_UNVERIFIED", "backing could not be verified right now; access denied");
      }
      const decision = routeDecision(rec, comp.key, this.now, this.d.obsWindowSec);
      const link = l.links.find((x) => x.key === comp.key)!;
      if (decision !== "allow" || !link.accessToken) {
        this.d.store.event(rentalId, "access.denied", { reason: decision === "allow" ? "no_component_token" : decision, role });
        return fail(503, "BACKING_UNVERIFIED", "component access cannot be verified");
      }
      const r = await this.d.client.operate(link.accessUrl, link.resourceId, link.accessToken, op);
      this.d.store.event(rentalId, "access.forwarded", { role, operation: op, status: r.status });
      if (r.status === 0) return fail(503, "COMPONENT_UNREACHABLE");
      return ok(r.status === 200 ? 200 : 502, { operation, component: role, componentStatus: r.status, result: r.body });
    });
  }

  // ------------------------------------------------------------------ release / cancel
  /** Customer ended the rental (release or expiry already applied to the inner rental). */
  ended(rentalId: string, how: "RELEASED" | "EXPIRED"): Promise<CompositeRental> {
    return this.serial(rentalId, async () => {
      const l = this.load(rentalId);
      if (l.rec.state === "ACTIVE" || l.rec.state === "DEGRADED") this.apply(l.rec, { type: how }, "composite.ended");
      await this.runObligationsUnlocked(rentalId);
      return this.load(rentalId).rec;
    });
  }

  cancelled(rentalId: string): Promise<CompositeRental> {
    return this.serial(rentalId, async () => {
      const l = this.load(rentalId);
      if (l.meta.phase === "opening") await this.openUnlocked(rentalId);
      const cur = this.load(rentalId).rec;
      if (cur.state === "HELD") this.apply(cur, { type: "HOLD_LAPSED" }, "composite.cancelled");
      await this.runObligationsUnlocked(rentalId);
      return this.load(rentalId).rec;
    });
  }

  // ------------------------------------------------------------------ obligations
  runObligations(rentalId: string): Promise<CompositeRental> {
    return this.serial(rentalId, async () => {
      await this.runObligationsUnlocked(rentalId);
      return this.load(rentalId).rec;
    });
  }

  private close(rec: CompositeRental, id: string, evidence: string, label: string, detail: object): CompositeRental {
    const next = { ...rec, obligations: advanceObligation(rec.obligations, id, "done", evidence) };
    this.d.store.save(next, label, { obligation: id, evidence, ...detail });
    return next;
  }

  private async runObligationsUnlocked(rentalId: string) {
    let l = this.load(rentalId);
    let rec = l.rec;
    for (const o of rec.obligations) {
      if (o.state === "done" || o.kind !== "release_component") continue;
      const link = l.links.find((x) => x.key === o.target);
      if (!link) continue;
      if (!link.componentRentalId) {
        const reserveUnknown = this.d.store
          .events(rentalId)
          .some((e) => e.event === "component.reserve_unknown" && e.detail?.role === link.role);
        if (!reserveUnknown) {
          // Definitively refused: no reservation of ours exists.
          rec = this.close(rec, o.id, "no_component_rental", "obligation.done", { role: link.role });
          continue;
        }
        // Reserve outcome unknown: replay the SAME idempotent reserve to learn whether a rental exists.
        const rr = await this.d.client.reserve(link.providerUrl, link.renterKey, {
          resourceId: link.resourceId,
          durationSec: link.durationSec,
          payer: this.d.payer.payer,
          idempotencyKey: link.idempotencyKey,
        });
        const outcome = classifyOutcome(rr, { success: [200, 201], paymentSigned: false });
        if (outcome === "definitive_rejection") {
          rec = this.close(rec, o.id, `no_component_rental:${rr.body.error}`, "obligation.done", { role: link.role });
          continue;
        }
        if (outcome === "unknown" || typeof rr.body?.rentalId !== "string") {
          this.d.store.event(rentalId, "obligation.retry_later", { obligation: o.id, role: link.role, status: rr.status });
          continue;
        }
        this.d.store.updateLink(rentalId, link.key, { componentRentalId: rr.body.rentalId });
        link.componentRentalId = rr.body.rentalId;
      }
      const crId = link.componentRentalId as string;
      const rel = await this.d.client.release(link.providerUrl, crId, link.renterKey);
      if (rel.status === 200) {
        rec = this.close(rec, o.id, `released:${rel.body?.endedAt ?? "?"}`, "obligation.done", { role: link.role, via: "release" });
        continue;
      }
      if (rel.status !== 0) {
        const can = await this.d.client.cancel(link.providerUrl, crId, link.renterKey);
        if (can.status === 200) {
          rec = this.close(rec, o.id, `cancelled:${can.body?.endedAt ?? "?"}`, "obligation.done", { role: link.role, via: "cancel" });
          continue;
        }
        const seen = await this.observe(link);
        if (DEFINITELY_GONE.includes(seen.state)) {
          rec = this.close(rec, o.id, `observed:${seen.state}@${seen.at}`, "obligation.done", { role: link.role, via: "observe" });
          continue;
        }
      }
      // Provider down or the component's payment unresolved: keep the obligation, retry later.
      if (o.state === "open") {
        rec = { ...rec, obligations: advanceObligation(rec.obligations, o.id, "pending", null) };
        this.d.store.save(rec);
      }
      this.d.store.event(rentalId, "obligation.retry_later", { obligation: o.id, role: link.role, status: rel.status });
    }
    l = this.load(rentalId);
    rec = l.rec;
    // C3-F2: the customer refund and the component releases are INDEPENDENT obligations. A record
    // persisted by the previous version in RECOVERY_REQUIRED is moved to REFUND_DUE at once; its
    // open release obligations stay open and keep being worked above, each with its own evidence.
    if (rec.state === "RECOVERY_REQUIRED") rec = this.apply(rec, { type: "RECOVERY_RESOLVED" }, "composite.recovery_resolved");
    this.recordAccounting(l, rec);
    // Customer refund (only when owed), without waiting for any component release.
    // Never reported complete without a confirmed refund txid.
    if (rec.state === "REFUND_DUE") rec = await this.submitRefund(rec, l.meta.payer);
    if (rec.state === "REFUND_PENDING" && rec.refundTxId) {
      const v = await this.d.refunds.verify(rec.refundTxId);
      if (v === "confirmed") {
        rec = this.apply(rec, { type: "REFUND_CONFIRMED", txId: rec.refundTxId }, "refund.confirmed", { txId: rec.refundTxId });
        this.recordAccounting(l, rec);
      } else this.d.store.event(rentalId, "refund.unverified", { txId: rec.refundTxId });
    }
  }

  /**
   * C3-F2 / M8 accounting (idempotent, one row per (rental, kind, component)). Once the composite
   * cannot be delivered after customer payment: the customer refund owed, and an agency_loss per
   * component whose payment we signed (component payments are not refunded by a release; the
   * agency absorbs them, M8). basis "paid" = confirmed; "unknown_outcome" = signed, outcome not
   * known (upper bound). customer_refund_settled only with the confirmed refund txId.
   */
  private recordAccounting(l: Loaded, rec: CompositeRental) {
    if (!REFUND_STATES.includes(rec.state) || !rec.customerPaymentTxId) return;
    const owed = rec.obligations.find((o) => o.kind === "refund_customer");
    if (!owed) return;
    this.d.store.addAccounting({
      rentalId: rec.rentalId,
      kind: "customer_refund_owed",
      componentKey: "",
      role: null,
      amount: owed.amount ?? rec.price,
      txId: rec.customerPaymentTxId,
      detail: { state: rec.state },
    });
    for (const link of l.links) {
      if (!link.paymentTxId) continue;
      const h = rec.components.find((c) => c.key === link.key);
      this.d.store.addAccounting({
        rentalId: rec.rentalId,
        kind: "agency_loss",
        componentKey: link.key,
        role: link.role,
        amount: link.amount,
        txId: link.paymentTxId,
        detail: { basis: h?.paymentStatus === "confirmed" ? "paid" : "unknown_outcome", paymentStatus: h?.paymentStatus ?? null },
      });
    }
    if (rec.state === "REFUNDED" && rec.refundTxId)
      this.d.store.addAccounting({
        rentalId: rec.rentalId,
        kind: "customer_refund_settled",
        componentKey: "",
        role: null,
        amount: owed.amount ?? rec.price,
        txId: rec.refundTxId,
        detail: { evidence: owed.evidence },
      });
  }

  /**
   * C3-P2-1 write-ahead refund: the intent (txId + payload) is persisted BEFORE it is sent; a
   * restart resends the SAME intent and never prepares a new one (unless the old txId was
   * superseded with owner-approved evidence, REFUND_ABSENT).
   */
  private async submitRefund(rec: CompositeRental, payer: string): Promise<CompositeRental> {
    const rentalId = rec.rentalId;
    const req = { rentalId, amount: rec.price, to: payer, customerPaymentTxId: rec.customerPaymentTxId };
    const refunds = this.d.refunds;
    let intent = this.d.store.refundIntent(rentalId);
    const superseded = intent?.txId && (rec.supersededRefundTxIds ?? []).some((s) => s.txId === intent!.txId);
    if (intent?.state === "submit_started" && !intent.txId) {
      // Legacy one-step submit interrupted: outcome unknown → never submit again automatically.
      this.d.store.event(rentalId, "refund.submit_outcome_unknown", { mode: refunds.mode });
      return rec;
    }
    if (!intent || superseded) {
      if (refunds.prepare && refunds.send) {
        const p = await refunds.prepare(req);
        if (!p) return rec;
        this.d.store.putRefundIntent({ rentalId, txId: p.txId, payload: p.payload, state: "prepared" }, { mode: refunds.mode });
      } else {
        this.d.store.putRefundIntent({ rentalId, txId: null, payload: null, state: "submit_started" }, { mode: refunds.mode });
        this.d.faults?.("after_refund_intent", { rentalId });
        const sub = await refunds.submit(req);
        if (!sub) {
          this.d.store.dropRefundIntent(rentalId); // definitively not submitted
          return rec;
        }
        this.d.store.markRefundIntent(rentalId, { txId: sub.txId, state: "sent" });
        return this.apply(rec, { type: "REFUND_SUBMITTED", txId: sub.txId }, "refund.submitted", { txId: sub.txId, mode: refunds.mode });
      }
      this.d.faults?.("after_refund_intent", { rentalId });
      intent = this.d.store.refundIntent(rentalId)!;
    }
    if (!intent.txId) return rec;
    if (intent.payload && refunds.send) {
      const sent = await refunds.send({ txId: intent.txId, payload: intent.payload });
      if (sent !== "sent") {
        this.d.store.event(rentalId, "refund.send_unknown", { txId: intent.txId });
        return rec; // stays REFUND_DUE; the SAME intent is resent next time
      }
    }
    this.d.store.markRefundIntent(rentalId, { state: "sent" });
    return this.apply(rec, { type: "REFUND_SUBMITTED", txId: intent.txId }, "refund.submitted", { txId: intent.txId, mode: refunds.mode });
  }

  // ------------------------------------------------------------------ reconciliation
  /** Resume whatever a crash or an outage interrupted. Safe to call at any time. */
  reconcile(rentalId: string): Promise<CompositeRental> {
    return this.advance(rentalId);
  }
}
