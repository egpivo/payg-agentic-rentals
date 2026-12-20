// C4-F1: manifest / quote separation for the composite's own catalogue.
//
// The catalogue entry discovered at startup fixes the composition MANIFEST (material identity:
// components, structure, roles, resale permission → manifestHash). Component QUOTES (price,
// currency, quoteId, expiry) are refreshed through the ordinary protocol: before every new
// reservation, and when the published customer quote has expired.
//
//  - Material manifest change → the entry is NOT adopted; reservations are refused with
//    MANIFEST_CHANGED until the operator restarts (full discovery + validation).
//  - Quote change → a new customer quote is issued (new quoteId; new price only if the total
//    price changes: fixed `price`, or cost + `markup`). Every issued quote is recorded.
//  - An expired quote is never reused: an expired published quote is refreshed or refused.
import type { RentalService } from "@payg/rental-server";
import { type CatalogEntry, DEFAULT_QUOTE_TTL_SEC, type DiscoverOne, discoverOne, type Margins, upgradeEntry } from "./catalog.ts";
import type { ProtocolClient } from "./client.ts";
import type { CompositeInstance } from "./config.ts";
import type { CompositeStore } from "./store.ts";

export type Refresh = DiscoverOne;

export class QuoteBook {
  /** manifestHash of the entry validated at startup, per resourceId (the committed structure). */
  private readonly baseline = new Map<string, string>();
  private readonly inflight = new Map<string, Promise<Refresh>>();

  constructor(
    private readonly cfg: CompositeInstance,
    private readonly client: ProtocolClient,
    private readonly margins: Margins,
    private readonly now: () => number,
    private readonly catalog: Map<string, CatalogEntry>,
    private readonly store: CompositeStore,
    private readonly inner: RentalService,
  ) {
    for (const [id, e] of catalog) {
      upgradeEntry(e);
      this.baseline.set(id, e.manifestHash!);
      if (e.quote) this.store.recordQuote(e.quote);
    }
  }

  get ttlSec() {
    return this.cfg.composition.quoteTtlSec ?? DEFAULT_QUOTE_TTL_SEC;
  }

  /** Re-discover the component quotes of one resource; adopt them unless the manifest changed. */
  refresh(resourceId: string): Promise<Refresh> {
    const running = this.inflight.get(resourceId);
    if (running) return running;
    const p = this.refreshNow(resourceId).finally(() => this.inflight.delete(resourceId));
    this.inflight.set(resourceId, p);
    return p;
  }

  private async refreshNow(resourceId: string): Promise<Refresh> {
    const rc = this.cfg.resources.find((r) => r.resourceId === resourceId);
    if (!rc) return { ok: false, reason: "MANIFEST_CHANGED", detail: `${resourceId}: not configured` };
    const r = await discoverOne(this.cfg, rc, this.client, this.margins, this.now(), this.ttlSec);
    if (!r.ok) {
      this.store.event(null, "catalog.quote_refresh_failed", { resourceId, reason: r.reason, detail: r.detail.slice(0, 200) });
      return r;
    }
    const base = this.baseline.get(resourceId);
    if (r.entry.manifestHash !== base) {
      this.store.event(null, "catalog.manifest_changed", { resourceId, manifestHash: base, observedManifestHash: r.entry.manifestHash });
      return { ok: false, reason: "MANIFEST_CHANGED", detail: `${resourceId}: material manifest changed since validation` };
    }
    const prev = this.catalog.get(resourceId);
    this.catalog.set(resourceId, r.entry);
    this.inner.replaceResource(r.entry.resource);
    this.store.recordQuote(r.entry.quote!);
    if (prev?.quote?.quoteId !== r.entry.quote!.quoteId)
      this.store.event(null, "catalog.quote_issued", {
        resourceId,
        quoteId: r.entry.quote!.quoteId,
        manifestId: r.entry.quote!.manifestId,
        manifestHash: r.entry.quote!.manifestHash,
        price: r.entry.quote!.price,
        previousPrice: prev?.quote?.price ?? null,
        componentQuoteHashes: r.entry.quote!.componentQuoteHashes,
        expiresAt: r.entry.quote!.expiresAt,
      });
    this.store.saveCatalog([{ resourceId, manifestId: r.entry.resource.manifestId, entry: r.entry }]);
    return r;
  }

  /** Keep the published quote fresh (an expired one is refreshed; on failure it stays expired). */
  async current(resourceId: string): Promise<void> {
    const e = this.catalog.get(resourceId);
    if (!e?.quote || e.quote.expiresAt > this.now()) return;
    await this.refresh(resourceId);
  }
}
