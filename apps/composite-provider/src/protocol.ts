// The Composite Provider's customer-facing side: the ORDINARY rental protocol (RentalProtocol),
// implemented by wrapping a stock RentalService (same reserve/402/x402/release/view code as every
// primitive provider) and coordinating it with the orchestrator. A customer, or another
// Composite Provider, needs no composite-specific client.
import { randomBytes } from "node:crypto";
import {
  type CompositeRental,
  componentKey,
  componentReleaseStatus,
  customerRefundStatus,
  projectState,
  refundLiability,
} from "@payg/rental-domain";
import { fail, type HttpResult, ok, type RentalProtocol, type RentalService, sha256 } from "@payg/rental-server";
import { type CatalogEntry, type CompositeQuote, commitmentOf, quoteHash } from "./catalog.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { QuoteBook, Refresh } from "./quotes.ts";
import type { CompositeStore } from "./store.ts";

const ACQUIRING_LIKE = ["SETTLING", "UNKNOWN", "ACQUIRING"];

export class CompositeProtocol implements RentalProtocol {
  constructor(
    private readonly inner: RentalService,
    private readonly orch: Orchestrator,
    private readonly store: CompositeStore,
    private readonly catalog: Map<string, CatalogEntry>,
    private readonly quotes?: QuoteBook,
  ) {}

  /** C4-F1: published resources carry manifestHash + the current (non-expired when possible) quote. */
  async listResources() {
    if (this.quotes) for (const id of this.catalog.keys()) await this.quotes.current(id);
    return this.inner.listResources();
  }
  async getResource(resourceId: string) {
    if (this.quotes && this.catalog.has(resourceId)) await this.quotes.current(resourceId);
    return this.inner.getResource(resourceId);
  }

  /** Public view of a customer quote (what a customer authorizes by naming its quoteId). */
  private quoteView(q: CompositeQuote | undefined) {
    return q
      ? {
          quoteId: q.quoteId,
          price: q.price,
          asset: q.asset,
          durationSec: q.durationSec,
          manifestHash: q.manifestHash,
          expiresAt: q.expiresAt,
        }
      : null;
  }

  private refusal(r: Exclude<Refresh, { ok: true }>, resourceId: string): HttpResult {
    const quote = this.quoteView(this.catalog.get(resourceId)?.quote);
    if (r.reason === "PRICE_BELOW_COST")
      return fail(409, "QUOTE_CHANGED", "component costs now exceed the composite price; not offered at this price", { quote: null });
    return fail(409, r.reason, "the composite cannot be reserved on its validated terms; nothing was reserved or paid", {
      ...(r.reason === "MANIFEST_CHANGED" ? {} : { quote }),
    });
  }

  /**
   * C4-F1 customer authorization. Without `quoteId` the customer reserves at the published price
   * (the 402 challenge states it before anything is paid). With `quoteId` the named quote must be
   * one this composite issued, unexpired, for the same material manifest and the same total
   * price; a new quoteId/expiry at the same price is a harmless update and is accepted.
   */
  private authorize(asked: unknown, current: CompositeQuote): HttpResult | null {
    if (asked === undefined) return null;
    const now = Math.floor(this.orch.clockNow());
    const quote = this.quoteView(current);
    if (typeof asked !== "string") return fail(400, "BAD_REQUEST", "quoteId must be a string");
    const prev = this.store.issuedQuote(asked);
    if (!prev || prev.resourceId !== current.resourceId)
      return fail(409, "QUOTE_CHANGED", "unknown quote; re-authorize with the current quote", { quote });
    if (prev.manifestHash !== current.manifestHash)
      return fail(409, "MANIFEST_CHANGED", "the composition changed since this quote; nothing was reserved", { quote });
    if (prev.expiresAt <= now) return fail(409, "QUOTE_EXPIRED", "the quote has expired; re-authorize with the current quote", { quote });
    if (prev.price !== current.price)
      return fail(409, "QUOTE_CHANGED", "the total price changed; re-authorize with the current quote", {
        quote,
        previousPrice: prev.price,
      });
    return null;
  }

  /** The composite's manifest plus every verified manifest below it (for the next level up). */
  manifest(resourceId: string): HttpResult {
    const e = this.catalog.get(resourceId);
    if (!e) return fail(404, "NOT_FOUND");
    return ok(200, { manifestId: e.resource.manifestId, manifest: e.manifest, nestedManifests: e.nestedManifests });
  }

  private authed(rentalId: string, renterKey: string | undefined): HttpResult | null {
    const v = this.inner.view(rentalId, renterKey);
    return v.status === 200 ? null : v;
  }

  // ------------------------------------------------------------------ reserve
  async reserve(input: Record<string, unknown>, agentRef: string, renterKey: string | undefined): Promise<HttpResult> {
    const resourceId = String(input.resourceId);
    // C4-F1: a NEW reservation is made on refreshed quotes and the validated manifest. A replay of
    // an earlier request (same agentRef + idempotencyKey) returns that reservation unchanged.
    if (this.quotes && this.catalog.has(resourceId) && renterKey && !this.inner.priorReservation(agentRef, input.idempotencyKey)) {
      const fr = await this.quotes.refresh(resourceId);
      // UNREACHABLE: fall through on the last validated terms; the orchestrator re-checks every
      // component before reserving it and refuses (fail closed) while one cannot be checked.
      if (!fr.ok && fr.reason !== "UNREACHABLE") return this.refusal(fr, resourceId);
      const q = this.catalog.get(resourceId)?.quote;
      if (fr.ok && q) {
        const denied = this.authorize(input.quoteId, q);
        if (denied) return denied;
      } else if (input.quoteId !== undefined)
        return fail(409, "QUOTE_EXPIRED", "quotes cannot be refreshed right now; nothing was reserved", { quote: null });
    }
    const res = this.inner.reserve(input, agentRef, renterKey);
    if (res.status !== 201 && res.status !== 200) return res;
    const body = res.body as { rentalId: string; holdUntil: number };
    const rentalId = body.rentalId;
    if (res.status === 201) {
      const entry = this.catalog.get(String(input.resourceId))!;
      const components = entry.components.map((c) => ({
        key: c.key,
        requestId: `cmp-${sha256(`${rentalId}\u0000${c.key}`).slice(0, 40)}`,
        rentalId: null,
        observed: null,
        paymentRef: null,
        paymentStatus: "none" as const,
      }));
      const placeholder: CompositeRental = {
        rentalId,
        manifestId: entry.resource.manifestId,
        price: entry.manifest.price,
        state: "HELD",
        holdUntil: null,
        exclusiveUntil: null,
        components,
        obligations: [],
        customerPaymentTxId: null,
        refundTxId: null,
      };
      this.store.insertOpening(
        {
          rentalId,
          resourceId: entry.resource.resourceId,
          manifestId: entry.resource.manifestId,
          durationSec: entry.manifest.durationSec,
          payer: String(input.payer),
          phase: "opening",
        },
        placeholder,
        entry.components.map((c, i) => ({
          rentalId,
          key: componentKey(c.ref),
          role: c.role,
          providerId: c.providerId,
          providerUrl: c.providerUrl,
          accessUrl: c.accessUrl,
          resourceId: c.resourceId,
          durationSec: c.durationSec,
          amount: c.amount,
          payTo: c.payTo,
          idempotencyKey: components[i].requestId,
          renterKey: randomBytes(32).toString("base64url"),
          // C4-P2-1: bind this reservation to the quote / manifest validated at discovery.
          boundRefHash: quoteHash(c.ref),
          boundManifestId: c.ref.declared.manifestId ?? null,
          // C4-F1: material identity and the committed component quote, separately.
          boundMaterialHash: c.materialHash ?? null,
          boundNestedManifestHash: c.nestedManifestHash ?? null,
          boundQuote: c.quote ? JSON.stringify(c.quote) : null,
        })),
        this.commitmentFor(rentalId, entry, input.quoteId),
      );
    }
    const rec = await this.orch.open(rentalId);
    if (rec.state !== "HELD") return this.unavailable(rentalId, rec);
    const peek = this.inner.peek(rentalId)!;
    const c = this.store.commitment(rentalId);
    return ok(res.status, {
      ...body,
      holdUntil: peek.holdUntil,
      composite: {
        manifestId: rec.manifestId,
        components: rec.components.length,
        ...(c ? { manifestHash: c.manifestHash, quoteId: c.quoteId, commitmentHash: c.commitmentHash } : {}),
      },
    });
  }

  /** C4-F1: the reservation commitment (manifest hash + component quotes + price + authorization). */
  private commitmentFor(rentalId: string, entry: CatalogEntry, askedQuoteId: unknown) {
    if (!entry.quote || !entry.manifestHash) return undefined;
    const c = commitmentOf({
      rentalId,
      resourceId: entry.resource.resourceId,
      manifestId: entry.resource.manifestId,
      manifestHash: entry.manifestHash,
      compositeQuoteId: entry.quote.quoteId,
      price: entry.manifest.price,
      componentQuotes: entry.components.filter((x) => x.quote).map((x) => x.quote!),
      authorization:
        typeof askedQuoteId === "string"
          ? { kind: "quote", customerQuoteId: askedQuoteId }
          : { kind: "published_price", customerQuoteId: null },
      committedAt: Math.floor(this.orch.clockNow()),
    });
    return {
      manifestId: c.manifestId,
      manifestHash: c.manifestHash,
      quoteId: c.compositeQuoteId,
      price: c.price,
      commitmentHash: c.commitmentHash,
      json: c,
    };
  }

  private unavailable(rentalId: string, rec: CompositeRental): HttpResult {
    const l = this.store.get(rentalId)!;
    const owed = refundLiability(rec);
    // C4-P2-1: a component that changed since discovery is reported explicitly.
    const changed = this.store.events(rentalId).find((e) => e.event === "component.binding_rejected");
    if (changed && rec.state === "REFUSED")
      return fail(409, changed.detail.reason, "a component changed since discovery; reservation refused, nothing paid", {
        rentalId,
        component: changed.detail.role,
      });
    return fail(409, "COMPONENT_UNAVAILABLE", "a backing resource is unavailable", {
      rentalId,
      unavailable: l.links.filter((x) => rec.components.find((c) => c.key === x.key)?.observed?.state !== "HELD").map((x) => x.role),
      ...(owed !== "0" ? { refund: { status: "owed", amount: owed } } : {}),
    });
  }

  // ------------------------------------------------------------------ activate
  async activate(rentalId: string, renterKey: string | undefined, header: string | undefined, url: string): Promise<HttpResult> {
    const denied = this.authed(rentalId, renterKey);
    if (denied) return denied;
    let l = this.store.get(rentalId);
    if (!l) return fail(404, "NOT_FOUND");
    if (l.meta.phase === "opening") await this.orch.open(rentalId);
    l = this.store.get(rentalId)!;

    if (l.rec.state === "HELD") {
      if (!header) return this.inner.activate(rentalId, renterKey, header, url); // 402 challenge
      // Every component hold is re-observed BEFORE the customer payment may be claimed.
      if (!(await this.orch.preflight(rentalId))) return this.unavailable(rentalId, this.store.get(rentalId)!.rec);
      const res = await this.inner.activate(rentalId, renterKey, header, url);
      if (res.status === 200 && typeof (res.body as any)?.accessToken === "string")
        this.store.setPendingToken(rentalId, (res.body as any).accessToken);
      const rec = await this.orch.advance(rentalId);
      return this.activationReply(rentalId, rec, res);
    }
    if (ACQUIRING_LIKE.includes(l.rec.state)) await this.orch.advance(rentalId);
    const res = await this.inner.activate(rentalId, renterKey, header, url);
    return this.activationReply(rentalId, this.store.get(rentalId)!.rec, res);
  }

  private activationReply(rentalId: string, rec: CompositeRental, innerRes: HttpResult): HttpResult {
    switch (rec.state) {
      case "ACTIVE": {
        if (innerRes.status !== 200) return innerRes;
        const body = { ...(innerRes.body as Record<string, any>) };
        body.rental = { ...body.rental, state: "ACTIVE", exclusiveUntil: Math.min(body.rental.exclusiveUntil, rec.exclusiveUntil!) };
        const token = this.store.takePendingToken(rentalId);
        if (token) body.accessToken = token;
        body.composite = { state: rec.state, components: rec.components.length, backing: "verified" };
        return ok(200, body, innerRes.headers);
      }
      case "SETTLING":
      case "UNKNOWN":
      case "ACQUIRING":
        return ok(202, {
          state: rec.state === "UNKNOWN" ? "UNKNOWN" : "SETTLING",
          txId: rec.customerPaymentTxId,
          message: "payment received; acquiring backing rentals. Retry activate with the same payment header. Do not re-sign.",
        });
      case "HELD":
        return innerRes;
      case "REFUNDED":
        return fail(409, "REFUNDED", "backing failed; the payment was refunded", { refund: { status: "refunded", txId: rec.refundTxId } });
      default:
        return this.unavailable(rentalId, rec);
    }
  }

  // ------------------------------------------------------------------ view / release / cancel
  view(rentalId: string, renterKey: string | undefined): HttpResult {
    const res = this.inner.view(rentalId, renterKey);
    if (res.status !== 200) return res;
    const l = this.store.get(rentalId);
    if (!l) return res;
    const rec = l.rec;
    const p = projectState(rec.state);
    const body = { ...(res.body as Record<string, any>) };
    if ("state" in p) body.state = p.state;
    else body.error = p.error;
    if (rec.exclusiveUntil !== null && body.exclusiveUntil !== null)
      body.exclusiveUntil = Math.min(body.exclusiveUntil, rec.exclusiveUntil);
    if (rec.state === "HELD" && rec.holdUntil !== null) body.holdUntil = Math.min(body.holdUntil, rec.holdUntil);
    const commitment = this.store.commitment(rentalId);
    body.composite = {
      state: rec.state,
      manifestId: rec.manifestId,
      ...(commitment
        ? {
            manifestHash: commitment.manifestHash,
            commitment: { quoteId: commitment.quoteId, price: commitment.price, commitmentHash: commitment.commitmentHash },
          }
        : {}),
      components: l.links.map((x) => {
        const h = rec.components.find((c) => c.key === x.key);
        const inner = (h?.observed as { compositeState?: string } | null | undefined)?.compositeState;
        return {
          role: x.role,
          observed: h?.observed?.state ?? null,
          paymentStatus: h?.paymentStatus ?? "none",
          ...(inner ? { innerComposite: inner } : {}),
        };
      }),
      obligations: rec.obligations.map((o) => ({ kind: o.kind, state: o.state, evidence: o.evidence })),
      refund: this.refundView(rec),
      // C3-F2: component releases, tracked independently of the customer refund.
      releases: componentReleaseStatus(rec).map((x) => ({
        role: l.links.find((k) => k.key === x.key)?.role,
        state: x.state,
        evidence: x.evidence,
      })),
    };
    return ok(200, body);
  }

  /**
   * Task 011.0 (PR #22 review): refund evidence in the mode's vocabulary. evidenceSource is set ONLY
   * when the refund is "refunded" (REFUNDED with the refund_customer obligation closed by the same
   * verified txId, customerRefundStatus). A prepared/sent/unverified refund (status "submitted") or
   * an owed one carries evidenceSource null and confirmation "simulated_pending"/"none". In mock mode
   * the txId is a mock settlement id: never an explorer URL, never a round.
   */
  private refundView(rec: Parameters<typeof customerRefundStatus>[0] & { state: string; price: string }) {
    const status = customerRefundStatus(rec);
    const mock = this.inner.settlementMode === "mock";
    return {
      liability: refundLiability(rec),
      txId: rec.refundTxId,
      status,
      evidenceSource: status === "refunded" ? (mock ? "mock" : "chain") : null,
      confirmedRound: null,
      explorerUrl: null,
      ...(mock
        ? {
            mock: {
              settlementId: rec.refundTxId,
              confirmation: status === "refunded" ? "simulated_confirmed" : status === "submitted" ? "simulated_pending" : "none",
            },
          }
        : {}),
    };
  }

  // ------------------------------------------------------------------ token recovery (I-1)
  /**
   * Recover the customer-facing composite token after a lost activation response. Same rules as a
   * primitive provider (RentalService.rotateAccessToken): renterKey auth (401 / 404, no existence
   * leak), 409 unless the composite is ACTIVE with the customer payment confirmed, one atomic
   * hash swap (the old token is invalid at once; concurrent calls leave exactly one valid token).
   * Additionally the COMPOSITE must be ACTIVE (verified backing): the inner customer rental is
   * already ACTIVE while backing is still being acquired, and no token may leak then.
   * Serialized with orchestration steps for this rental. Never pays, never signs, never logs it.
   */
  rotateAccessToken(rentalId: string, renterKey: string | undefined): Promise<HttpResult> {
    const denied = this.authed(rentalId, renterKey);
    if (denied) return Promise.resolve(denied);
    return this.orch.exclusive(rentalId, async () => {
      const l = this.store.get(rentalId);
      if (!l) return fail(404, "NOT_FOUND");
      const rec = l.rec;
      if (rec.state !== "ACTIVE") {
        if (rec.state === "HELD") return fail(409, "NOT_ACTIVE", "rental is not active");
        if (ACQUIRING_LIKE.includes(rec.state))
          return fail(409, "PAYMENT_IN_PROGRESS", "payment or backing acquisition is unresolved; no token can be issued yet");
        if (rec.state === "ENDED" || rec.state === "EXPIRED")
          return fail(409, "RENTAL_ENDED", "rental has ended; access cannot be restored");
        if (rec.state === "REFUSED") return fail(409, "NOT_ACTIVE", "rental is not active");
        return fail(409, "REFUND_OWED", "backing failed; access cannot be restored");
      }
      const pay = this.inner.peek(rentalId)?.activationPayment;
      if (!rec.customerPaymentTxId || pay?.status !== "confirmed" || pay.txId !== rec.customerPaymentTxId)
        return fail(409, "PAYMENT_NOT_CONFIRMED", "activation payment is not confirmed");
      const res = this.inner.rotateAccessToken(rentalId, renterKey);
      // A withheld (pending) token is superseded by the rotation: never hand out a stale one.
      if (res.status === 200) this.store.dropPendingToken(rentalId);
      if (res.status !== 200) return res;
      const body = res.body as Record<string, any>;
      return ok(200, {
        ...body,
        exclusiveUntil: rec.exclusiveUntil !== null ? Math.min(body.exclusiveUntil, rec.exclusiveUntil) : body.exclusiveUntil,
        composite: { state: rec.state, components: rec.components.length, backing: "verified" },
      });
    });
  }

  quoteRenewal(): HttpResult {
    return fail(409, "RENEWAL_NOT_SUPPORTED", "composite renewals are not supported in this version");
  }
  payRenewal(): HttpResult {
    return fail(409, "RENEWAL_NOT_SUPPORTED", "composite renewals are not supported in this version");
  }

  async release(rentalId: string, renterKey: string | undefined): Promise<HttpResult> {
    const res = this.inner.release(rentalId, renterKey);
    if (res.status !== 200 || !this.store.get(rentalId)) return res;
    const r = res.body as { endReason: string };
    const rec = await this.orch.ended(rentalId, r.endReason === "released" ? "RELEASED" : "EXPIRED");
    return ok(200, {
      ...(res.body as object),
      backing: rec.obligations
        .filter((o) => o.kind === "release_component")
        .map((o) => ({ role: this.store.get(rentalId)!.links.find((x) => x.key === o.target)?.role, state: o.state })),
    });
  }

  async cancel(rentalId: string, renterKey: string | undefined): Promise<HttpResult> {
    const res = this.inner.cancel(rentalId, renterKey);
    if (res.status !== 200 || !this.store.get(rentalId)) return res;
    await this.orch.cancelled(rentalId);
    return res;
  }

  /** Access is valid only while the composite itself is ACTIVE (backing re-checked per forward). */
  introspect(token: unknown, resourceId: unknown): HttpResult {
    const r = this.inner.introspect(token, resourceId);
    const b = r.body as { active?: boolean; rentalId?: string };
    if (r.status !== 200 || !b.active || !b.rentalId) return r;
    const l = this.store.get(b.rentalId);
    if (l?.rec.state !== "ACTIVE") return ok(200, { active: false, reason: "not_backed" });
    return r;
  }
}
