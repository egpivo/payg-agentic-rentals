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
import type { CatalogEntry, Margins } from "./catalog.ts";
import { OP_SEPARATOR } from "./catalog.ts";
import type { ProtocolClient } from "./client.ts";
import type { ComponentPayer, RefundSettlement } from "./settlement.ts";
import type { CompositeStore, Link, Loaded } from "./store.ts";

/** Test-only fault injection: throwing here simulates a crash at that point. */
export type FaultHook = (point: FaultPoint, info: { rentalId: string; role?: string }) => void;
export type FaultPoint = "after_component_reserved" | "after_component_payment_intent" | "after_component_paid" | "before_backing_observed";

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
  faults?: FaultHook;
}

const RENTAL_STATES: readonly string[] = ["HELD", "SETTLING", "UNKNOWN", "ACTIVE", "ENDED", "EXPIRED"];
const DEFINITELY_GONE: readonly string[] = ["ENDED", "EXPIRED"];

export class Orchestrator {
  /** Rentals whose component holds were re-observed in THIS process just before payment. */
  private readonly preflighted = new Map<string, number>();
  /** Per-rental serialization: one orchestration step at a time per composite rental. */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly d: OrchestratorDeps) {}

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
    const unobservable: ComponentObservation = { state: "UNOBSERVABLE", holdUntil: null, exclusiveUntil: null, at: this.now };
    if (!link.componentRentalId) return unobservable;
    const r = await this.d.client.view(link.providerUrl, link.componentRentalId, link.renterKey);
    if (r.status !== 200 || !RENTAL_STATES.includes(r.body?.state)) return unobservable;
    return {
      state: r.body.state as RentalState,
      holdUntil: typeof r.body.holdUntil === "number" ? r.body.holdUntil : null,
      exclusiveUntil: typeof r.body.exclusiveUntil === "number" ? r.body.exclusiveUntil : null,
      at: this.now,
    };
  }

  private async observeAll(l: Loaded): Promise<Map<string, ComponentObservation>> {
    const out = new Map<string, ComponentObservation>();
    for (const link of l.links) out.set(link.key, await this.observe(link));
    return out;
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
    for (const link of l.links) {
      if (link.componentRentalId) {
        obs.set(link.key, await this.observe(link));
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
        obs.set(link.key, {
          state: r.body.state,
          holdUntil: typeof r.body.holdUntil === "number" ? r.body.holdUntil : null,
          exclusiveUntil: null,
          at: this.now,
        });
        this.d.faults?.("after_component_reserved", { rentalId, role: link.role });
      } else {
        refused.push(link.key);
        this.d.store.event(rentalId, "component.refused", { role: link.role, status: r.status, error: r.body?.error ?? null });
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

  // ------------------------------------------------------------------ activation
  /** Re-observe every component hold right before customer payment. False = refused, nothing paid. */
  preflight(rentalId: string): Promise<boolean> {
    return this.serial(rentalId, async () => {
      const l = this.load(rentalId);
      if (l.rec.state !== "HELD") return false;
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
    try {
      this.apply(l.rec, { type: "CUSTOMER_PAYMENT_VERIFIED", txId, preflightPassed, holdsValid }, "customer.payment_claimed", { txId });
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
        }
        break;
      case "DEGRADED":
        rec = this.apply(rec, { type: "REFUND_OWED" }, "composite.refund_owed");
        this.endCustomerAccess(rentalId);
        break;
    }
    if (rec.state === "ACQUIRING") rec = await this.acquireUnlocked(rentalId);
    await this.runObligationsUnlocked(rentalId);
    return this.load(rentalId).rec;
  }

  /** Customer access ends (token revoked) whenever backing is lost or refunded. */
  private endCustomerAccess(rentalId: string) {
    this.d.inner.releaseInternal(rentalId);
    this.d.store.dropPendingToken(rentalId);
  }

  /** Pay every component (mock payer) and verify ACTIVE backing. Resumable after a crash. */
  private async acquireUnlocked(rentalId: string): Promise<CompositeRental> {
    let l = this.load(rentalId);
    let rec = l.rec;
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
      if (!link.paymentHeader) {
        const r402 = await this.d.client.activate(link.providerUrl, link.componentRentalId!, link.renterKey);
        const pr = r402.headers?.get("PAYMENT-REQUIRED");
        if (r402.status === 0) continue; // transport failure: retry later
        if (r402.status !== 402 || !pr) {
          rec = this.patchHolding(rec, link.key, { paymentStatus: "failed" });
          this.d.store.save(rec, "component.payment_refused", { role: link.role, status: r402.status, error: r402.body?.error ?? null });
          failed.push(link.key);
          continue;
        }
        let intent: { header: string; txId: string };
        try {
          intent = await this.d.payer.pay(pr, { payTo: link.payTo, amount: link.amount });
        } catch (e) {
          rec = this.patchHolding(rec, link.key, { paymentStatus: "failed" });
          this.d.store.save(rec, "component.payment_refused", { role: link.role, reason: (e as Error).message.slice(0, 120) });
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
          this.d.store.event(rentalId, "component.payment_intent", { role: link.role, txId: intent.txId, amount: link.amount });
        });
        this.d.faults?.("after_component_payment_intent", { rentalId, role: link.role });
        link = this.load(rentalId).links.find((x) => x.key === link0.key)!;
      }
      const res = await this.d.client.activate(link.providerUrl, link.componentRentalId!, link.renterKey, link.paymentHeader!);
      if (res.status === 200) {
        if (typeof res.body?.accessToken === "string") this.d.store.updateLink(rentalId, link.key, { accessToken: res.body.accessToken });
        rec = this.patchHolding(rec, link.key, { paymentStatus: "confirmed" });
        this.d.store.save(rec, "component.paid", {
          role: link.role,
          txId: link.paymentTxId,
          tokenReceived: typeof res.body?.accessToken === "string",
        });
      } else if (res.status === 202 || res.status === 0 || res.status >= 500) {
        rec = this.patchHolding(rec, link.key, { paymentStatus: "unknown" });
        this.d.store.save(rec, "component.payment_unknown", { role: link.role, txId: link.paymentTxId, status: res.status });
      } else {
        rec = this.patchHolding(rec, link.key, { paymentStatus: "failed" });
        this.d.store.save(rec, "component.payment_failed", {
          role: link.role,
          txId: link.paymentTxId,
          status: res.status,
          error: res.body?.error ?? null,
        });
        failed.push(link.key);
      }
      this.d.faults?.("after_component_paid", { rentalId, role: link.role });
    }
    if (failed.length > 0) return this.componentFailed(rec, failed);
    if (rec.components.some((c) => c.paymentStatus !== "confirmed")) return rec; // stays ACQUIRING; reconciler resumes

    this.d.faults?.("before_backing_observed", { rentalId });
    l = this.load(rentalId);
    const obs = await this.observeAll(l);
    rec = this.withObservations(rec, obs);
    const gone = l.links.filter((x) => {
      const s = obs.get(x.key)?.state;
      return s !== undefined && s !== "ACTIVE" && s !== "UNOBSERVABLE" && s !== "SETTLING" && s !== "UNKNOWN";
    });
    if (gone.length > 0)
      return this.componentFailed(
        rec,
        gone.map((x) => x.key),
      );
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

      const obs = await this.observeAll(l);
      let rec = this.withObservations(l.rec, obs);
      const lost = l.links.filter((x) => DEFINITELY_GONE.includes(obs.get(x.key)?.state ?? ""));
      if (lost.length > 0) {
        rec = this.apply(rec, { type: "COMPONENT_NOT_ACTIVE", key: lost[0].key }, "composite.degraded", { lost: lost.map((x) => x.role) });
        rec = this.apply(rec, { type: "REFUND_OWED" }, "composite.refund_owed");
        this.endCustomerAccess(rentalId);
        await this.runObligationsUnlocked(rentalId);
        return fail(403, "COMPONENT_NOT_ACTIVE", "a backing rental is no longer active; refund owed");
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
        // No reservation of ours exists (refused, or never answered: an unpaid hold lapses by itself).
        rec = this.close(rec, o.id, "no_component_rental", "obligation.done", { role: link.role });
        continue;
      }
      const rel = await this.d.client.release(link.providerUrl, link.componentRentalId, link.renterKey);
      if (rel.status === 200) {
        rec = this.close(rec, o.id, `released:${rel.body?.endedAt ?? "?"}`, "obligation.done", { role: link.role, via: "release" });
        continue;
      }
      if (rel.status !== 0) {
        const can = await this.d.client.cancel(link.providerUrl, link.componentRentalId, link.renterKey);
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
    // Customer refund (only when owed). Never reported complete without a confirmed refund txid.
    l = this.load(rentalId);
    rec = l.rec;
    if (rec.state === "REFUND_DUE") {
      const sub = await this.d.refunds.submit({
        rentalId,
        amount: rec.price,
        to: l.meta.payer,
        customerPaymentTxId: rec.customerPaymentTxId,
      });
      if (sub)
        rec = this.apply(rec, { type: "REFUND_SUBMITTED", txId: sub.txId }, "refund.submitted", {
          txId: sub.txId,
          mode: this.d.refunds.mode,
        });
    }
    if (rec.state === "REFUND_PENDING" && rec.refundTxId) {
      const v = await this.d.refunds.verify(rec.refundTxId);
      if (v === "confirmed")
        this.apply(rec, { type: "REFUND_CONFIRMED", txId: rec.refundTxId }, "refund.confirmed", { txId: rec.refundTxId });
      else this.d.store.event(rentalId, "refund.unverified", { txId: rec.refundTxId });
    }
  }

  // ------------------------------------------------------------------ reconciliation
  /** Resume whatever a crash or an outage interrupted. Safe to call at any time. */
  reconcile(rentalId: string): Promise<CompositeRental> {
    return this.advance(rentalId);
  }
}
