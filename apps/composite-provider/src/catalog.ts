// Composite catalogue + manifest construction (Task 007.3). Each configured composite resource is
// resolved by DISCOVERY through the ordinary protocol (GET /resources/:id on every component
// provider). A component that is itself a composite publishes `kind: "composite"` and its manifest
// at GET /resources/:id/manifest; the nested manifests are verified (spec §8 item a) so depth,
// leaf and cycle limits use verified data. Nothing here assumes a component is primitive.
import { createHash } from "node:crypto";
import {
  ALGORAND_TESTNET,
  type ComponentRef,
  type CompositeResource,
  type CompositionManifest,
  canonicalJson,
  componentKey,
  componentRefFor,
  isCompositeResource,
  type ManifestId,
  manifestId,
  priceFor,
  providerIdOf,
  type Resource,
  toCompositeResource,
  USDC_TESTNET_ASA,
  validateManifest,
} from "@payg/rental-domain";
import type { ProtocolClient } from "./client.ts";
import type { CompositeInstance } from "./config.ts";

export class DiscoveryError extends Error {}

/**
 * C4-F1: a versioned component quote (price terms only). The component's IDENTITY (provider,
 * resource, structure, resale permission) is not part of it: that is the manifest material.
 */
export interface ComponentQuoteVersion {
  key: string;
  role: string;
  /** Base units, decimal string. */
  amount: string;
  /** Currency of the quote. */
  asset: { network: string; asaId: string };
  durationSec: number;
  /** Provider-published quoteId, or a derived one (same price terms → same id). */
  quoteId: string;
  /** Unix seconds; an expired quote is never reused. */
  expiresAt: number;
  quoteHash: string;
}

/**
 * C4-F1: the customer-facing quote of a composite. Binds the material manifest hash, every
 * component quote hash and the total price. Re-issued whenever a component quote is refreshed.
 */
export interface CompositeQuote {
  quoteId: string;
  resourceId: string;
  manifestId: ManifestId;
  manifestHash: string;
  price: string;
  asset: { network: string; asaId: string };
  durationSec: number;
  componentQuoteHashes: string[];
  issuedAt: number;
  expiresAt: number;
}

export interface CatalogComponent {
  key: string;
  role: string;
  providerId: string;
  providerUrl: string;
  accessUrl: string;
  resourceId: string;
  durationSec: number;
  amount: string;
  payTo: string;
  holdSec: number;
  operations: string[];
  ref: ComponentRef;
  /** C4-F1: material manifest hash of a composite component (null for a primitive). */
  nestedManifestHash?: string | null;
  /** C4-F1: hash of this component's material identity (structure, roles, resale permission). */
  materialHash?: string;
  /** C4-F1: the component quote this entry was built from. */
  quote?: ComponentQuoteVersion;
}

export interface CatalogEntry {
  resource: CompositeResource;
  manifest: CompositionManifest;
  /** Every verified manifest below this one, by manifestId (served to the next level up). */
  nestedManifests: Record<ManifestId, CompositionManifest>;
  components: CatalogComponent[];
  /** C4-F1: hash over the MATERIAL fields of the manifest only (no prices, no quote ids). */
  manifestHash?: string;
  /** C4-F1: the current customer quote. */
  quote?: CompositeQuote;
}

export interface Margins {
  settleSafetySec: number;
  activationBudgetSec: number;
  skewSec: number;
}

/** Operation names exposed by a composite: "<role>/<component operation>" (recursive for nested composites). */
export const OP_SEPARATOR = "/";

/** C4-F1: default lifetime of a quote the composite derives or issues. */
export const DEFAULT_QUOTE_TTL_SEC = 60;

export function selfProviderId(cfg: Pick<CompositeInstance, "publicUrl" | "payTo">) {
  return providerIdOf(cfg.publicUrl, cfg.payTo);
}

const sha = (v: unknown) => createHash("sha256").update(canonicalJson(v), "utf8").digest("hex");

// ---------------------------------------------------------------------------------------------
// C4-F1: manifest / quote / commitment versioning
// ---------------------------------------------------------------------------------------------

/**
 * Material identity of one component: provider, resource, role, bought duration, hold, payee,
 * resale permission, declared structure and (for a composite) the nested MATERIAL manifest hash.
 * Prices, currencies and quote ids/expiries are deliberately excluded.
 */
export function componentMaterial(ref: ComponentRef, nestedManifestHash: string | null) {
  return {
    providerId: ref.providerId,
    resourceId: ref.resourceId,
    role: ref.role,
    durationSec: ref.quote.durationSec,
    holdSec: ref.quote.holdSec,
    payTo: ref.quote.payTo,
    resaleAllowed: ref.quote.resaleAllowed === true,
    depth: ref.declared.depth,
    compositionPath: [...ref.declared.compositionPath],
    leaves: ref.declared.leaves ?? 1,
    nestedManifestHash,
  };
}

export function componentMaterialHash(ref: ComponentRef, nestedManifestHash: string | null): string {
  return sha(componentMaterial(ref, nestedManifestHash));
}

/**
 * Material manifest hash: like manifestId but over material fields only, recursively (a nested
 * composite contributes ITS material hash, not its manifestId, so a nested price change is not
 * material). Throws when a nested manifest is missing.
 */
export function manifestHashOf(m: CompositionManifest, nested: Record<ManifestId, CompositionManifest>, depth = 0): string {
  if (depth > 8) throw new DiscoveryError("manifest nesting too deep");
  const components = m.components
    .map((c) => {
      const nid = c.declared.manifestId;
      let nh: string | null = null;
      if (nid !== undefined) {
        const nm = nested[nid];
        if (!nm) throw new DiscoveryError(`nested manifest ${nid} missing`);
        nh = manifestHashOf(nm, nested, depth + 1);
      }
      return { key: componentKey(c), material: componentMaterial(c, nh) };
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return sha({
    v: "manifest-material/1",
    providerId: m.providerId,
    resourceId: m.resourceId,
    durationSec: m.durationSec,
    settlement: m.settlement,
    components,
  });
}

/** Published quote terms of a resource (a composite publishes quoteId / quoteExpiresAt). */
type QuotedResource = Resource & { quoteId?: unknown; quoteExpiresAt?: unknown; manifestHash?: unknown };

export function componentQuoteOf(
  r: QuotedResource,
  key: string,
  role: string,
  durationSec: number,
  amount: string,
  now: number,
  ttlSec: number,
): ComponentQuoteVersion {
  const asset = { network: r.asset.network, asaId: String(r.asset.asaId) };
  const published = typeof r.quoteExpiresAt === "number" ? r.quoteExpiresAt : Number.POSITIVE_INFINITY;
  const expiresAt = Math.min(published, now + ttlSec);
  const quoteId =
    typeof r.quoteId === "string" && r.quoteId.length > 0 && r.quoteId.length <= 128
      ? r.quoteId
      : `dq-${sha({ key, amount, asset, durationSec }).slice(0, 32)}`;
  const body = { key, role, amount, asset, durationSec, quoteId, expiresAt };
  return { ...body, quoteHash: sha(body) };
}

export function compositeQuoteOf(
  entry: Pick<CatalogEntry, "resource" | "manifest" | "components">,
  manifestHash: string,
  now: number,
  ttlSec: number,
): CompositeQuote {
  const componentQuoteHashes = entry.components.map((c) => c.quote?.quoteHash ?? "").sort();
  const expiresAt = Math.min(now + ttlSec, ...entry.components.map((c) => c.quote?.expiresAt ?? now));
  const body = {
    resourceId: entry.resource.resourceId,
    manifestId: entry.resource.manifestId,
    manifestHash,
    price: entry.manifest.price,
    asset: { network: entry.resource.asset.network, asaId: String(entry.resource.asset.asaId) },
    durationSec: entry.manifest.durationSec,
    componentQuoteHashes,
    expiresAt,
  };
  return { ...body, quoteId: `cq-${sha(body).slice(0, 32)}`, issuedAt: now };
}

/** The reservation commitment: what the customer authorized, hashed. Persisted in the journal. */
export interface ReservationCommitment {
  rentalId: string;
  resourceId: string;
  manifestId: ManifestId;
  manifestHash: string;
  compositeQuoteId: string;
  price: string;
  componentQuotes: ComponentQuoteVersion[];
  /** "quote": the customer named the quoteId; "published_price": reserved at the published price (402 states it). */
  authorization: { kind: "quote" | "published_price"; customerQuoteId: string | null };
  committedAt: number;
  commitmentHash: string;
}

export function commitmentOf(c: Omit<ReservationCommitment, "commitmentHash">): ReservationCommitment {
  return { ...c, commitmentHash: sha({ v: "reservation-commitment/1", ...c }) };
}

/** Outcome of discovering one configured composite resource. */
export type DiscoverOne =
  | { ok: true; entry: CatalogEntry }
  | { ok: false; reason: "UNREACHABLE" | "MANIFEST_CHANGED" | "QUOTE_EXPIRED" | "PRICE_BELOW_COST"; detail: string };

type ResourceCfg = CompositeInstance["resources"][number];

/**
 * Discover ONE configured composite resource through the ordinary protocol: every component is
 * fetched, nested manifests verified, the manifest validated, component quotes versioned, and the
 * customer price computed (fixed `price`, or component cost + `markup`).
 */
export async function discoverOne(
  cfg: Pick<CompositeInstance, "publicUrl" | "payTo">,
  rc: ResourceCfg,
  client: ProtocolClient,
  margins: Margins,
  now: number,
  ttlSec: number,
): Promise<DiscoverOne> {
  const selfId = selfProviderId(cfg);
  const nested: Record<ManifestId, CompositionManifest> = {};
  const components: CatalogComponent[] = [];
  const bad = (reason: "UNREACHABLE" | "MANIFEST_CHANGED" | "QUOTE_EXPIRED" | "PRICE_BELOW_COST", detail: string): DiscoverOne => ({
    ok: false,
    reason,
    detail,
  });
  for (const c of rc.components) {
    const res = await client.getResource(c.providerUrl, c.resourceId);
    if (res.status !== 200)
      return bad(
        res.status === 0 || res.status >= 500 ? "UNREACHABLE" : "MANIFEST_CHANGED",
        `${rc.resourceId}/${c.role}: component resource unavailable (HTTP ${res.status})`,
      );
    const r = res.body as QuotedResource;
    let amount: bigint;
    try {
      amount = priceFor(r, c.durationSec);
    } catch {
      return bad("MANIFEST_CHANGED", `${rc.resourceId}/${c.role}: no ${c.durationSec}s price tier at the component provider`);
    }
    if (typeof r.quoteExpiresAt === "number" && r.quoteExpiresAt <= now)
      return bad("QUOTE_EXPIRED", `${rc.resourceId}/${c.role}: the component's published quote has expired`);
    const providerId = providerIdOf(c.providerUrl, r.payTo);
    let nestedHash: string | null = null;
    if (isCompositeResource(r)) {
      const m = await client.getManifest(c.providerUrl, c.resourceId);
      if (m.status === 0 || m.status >= 500) return bad("UNREACHABLE", `${rc.resourceId}/${c.role}: manifest HTTP ${m.status}`);
      const got = m.body as { manifest?: CompositionManifest; nestedManifests?: Record<string, CompositionManifest> } | null;
      if (m.status !== 200 || !got?.manifest || manifestId(got.manifest) !== r.manifestId)
        return bad("MANIFEST_CHANGED", `${rc.resourceId}/${c.role}: nested manifest missing or not matching its manifestId`);
      nested[r.manifestId] = got.manifest;
      for (const [id, nm] of Object.entries(got.nestedManifests ?? {})) if (manifestId(nm) === id) nested[id] = nm;
      try {
        nestedHash = manifestHashOf(got.manifest, nested);
      } catch (e) {
        return bad("MANIFEST_CHANGED", `${rc.resourceId}/${c.role}: ${(e as Error).message}`);
      }
      if (typeof (r as QuotedResource).manifestHash === "string" && (r as QuotedResource).manifestHash !== nestedHash)
        return bad("MANIFEST_CHANGED", `${rc.resourceId}/${c.role}: published manifestHash does not match the served manifest`);
    }
    const ref = componentRefFor(providerId, r, c.role, c.durationSec, amount.toString());
    const key = componentKey(ref);
    components.push({
      key,
      role: c.role,
      providerId,
      providerUrl: c.providerUrl,
      accessUrl: c.accessUrl,
      resourceId: c.resourceId,
      durationSec: c.durationSec,
      amount: amount.toString(),
      payTo: r.payTo,
      holdSec: r.holdSec,
      operations: [...r.operations],
      ref,
      nestedManifestHash: nestedHash,
      materialHash: componentMaterialHash(ref, nestedHash),
      quote: componentQuoteOf(r, key, c.role, c.durationSec, amount.toString(), now, ttlSec),
    });
  }
  const cost = components.reduce((a, c) => a + BigInt(c.amount), 0n);
  const price = rc.markup !== undefined ? (cost + BigInt(rc.markup)).toString() : (rc.price as string);
  const manifest: CompositionManifest = {
    version: 1,
    providerId: selfId,
    resourceId: rc.resourceId,
    components: components.map((c) => c.ref),
    price,
    durationSec: rc.durationSec,
    settlement: "back_to_back",
  };
  const ctx = { ...margins, nestedManifests: nested };
  const v = validateManifest(manifest, ctx);
  if (!v.ok) {
    const codes = v.errors.map((e) => e.code);
    const detail = `${rc.resourceId}: invalid manifest: ${v.errors.map((e) => `${e.code}@${e.path}`).join(", ")}`;
    return bad(codes.every((x) => x === "PRICE_BELOW_COST") ? "PRICE_BELOW_COST" : "MANIFEST_CHANGED", detail);
  }
  // The customer hold must nest inside every component hold (N3).
  const minHold = Math.min(...components.map((c) => c.holdSec));
  const holdSec = Math.min(rc.holdSec, minHold - (margins.settleSafetySec + margins.activationBudgetSec));
  if (holdSec <= margins.settleSafetySec)
    return bad("MANIFEST_CHANGED", `${rc.resourceId}: component holds too short for a nested customer hold`);
  const resource = toCompositeResource(
    manifest,
    {
      type: rc.type,
      title: rc.title,
      exclusive: true,
      available: true,
      asset: { network: ALGORAND_TESTNET, asaId: USDC_TESTNET_ASA, decimals: 6 },
      payTo: cfg.payTo,
      holdSec,
      refundPolicy: "none",
      operations: components.flatMap((c) => c.operations.map((op) => `${c.role}${OP_SEPARATOR}${op}`)),
      resaleAllowed: rc.resaleAllowed,
    },
    ctx,
    { roles: components.map((c) => c.role) },
  );
  const manifestHash = manifestHashOf(manifest, nested);
  const entry: CatalogEntry = { resource, manifest, nestedManifests: nested, components, manifestHash };
  entry.quote = compositeQuoteOf(entry, manifestHash, now, ttlSec);
  publishQuote(entry);
  return { ok: true, entry };
}

/** The composite resource as published: plus manifestHash, quoteId and quoteExpiresAt (C4-F1). */
export function publishQuote(entry: CatalogEntry): void {
  const r = entry.resource as CompositeResource & { manifestHash?: string; quoteId?: string; quoteExpiresAt?: number };
  if (entry.manifestHash) r.manifestHash = entry.manifestHash;
  if (entry.quote) {
    r.quoteId = entry.quote.quoteId;
    r.quoteExpiresAt = entry.quote.expiresAt;
  }
}

/**
 * C4-F1: an entry restored from an older snapshot lacks versioning: the manifestHash is derived
 * from the stored manifests, and every quote is marked EXPIRED (a stored quote is never reused).
 */
export function upgradeEntry(entry: CatalogEntry): CatalogEntry {
  if (entry.manifestHash && entry.quote) return entry;
  if (!entry.manifestHash) entry.manifestHash = manifestHashOf(entry.manifest, entry.nestedManifests);
  for (const c of entry.components) {
    const nid = c.ref.declared.manifestId;
    if (c.nestedManifestHash === undefined)
      c.nestedManifestHash =
        nid !== undefined && entry.nestedManifests[nid] ? manifestHashOf(entry.nestedManifests[nid], entry.nestedManifests) : null;
    if (!c.materialHash) c.materialHash = componentMaterialHash(c.ref, c.nestedManifestHash ?? null);
    if (c.quote) c.quote = { ...c.quote, expiresAt: Math.min(c.quote.expiresAt, 0) };
  }
  if (entry.quote) entry.quote = { ...entry.quote, expiresAt: Math.min(entry.quote.expiresAt, 0) };
  publishQuote(entry);
  return entry;
}

export async function discover(
  cfg: CompositeInstance,
  client: ProtocolClient,
  margins: Margins,
  now = Math.floor(Date.now() / 1000),
): Promise<Map<string, CatalogEntry>> {
  const out = new Map<string, CatalogEntry>();
  const ttl = cfg.composition.quoteTtlSec ?? DEFAULT_QUOTE_TTL_SEC;
  for (const rc of cfg.resources) {
    const r = await discoverOne(cfg, rc, client, margins, now, ttl);
    if (!r.ok) throw new DiscoveryError(r.detail);
    out.set(rc.resourceId, r.entry);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// C4-P2-1: manifest / quote binding between discovery, reservation and access
// ---------------------------------------------------------------------------------------------

/** Hash of a component quote (ComponentRef, which carries the nested manifestId of a composite). */
export function quoteHash(ref: ComponentRef): string {
  return createHash("sha256").update(canonicalJson(ref), "utf8").digest("hex");
}

export type RevalidationFailure = "MANIFEST_CHANGED" | "QUOTE_CHANGED" | "QUOTE_EXPIRED" | "UNREACHABLE";
export interface Refreshed {
  ref: ComponentRef;
  refHash: string;
  manifestId: ManifestId | null;
  nestedManifestHash: string | null;
  quote: ComponentQuoteVersion;
}
export type Revalidation = { ok: true; fresh?: Refreshed } | { ok: false; reason: RevalidationFailure; detail: string };

export interface BoundComponent {
  refHash: string;
  manifestId: ManifestId | null;
  /** C4-F1: material identity hash bound at reservation (absent on rows written before C4-F1). */
  materialHash?: string | null;
  /** C4-F1: the committed component price (base units) and its currency. */
  amount?: string;
  asset?: { network: string; asaId: string } | null;
}

/**
 * Re-discover ONE component through the ordinary protocol and compare it with what was bound.
 *
 * C4-F1 (rows with a bound material hash):
 *  - MATERIAL identity (provider, resource, structure, roles, resale permission, nested material
 *    manifest hash) must be unchanged, and a composite's manifest must still validate →
 *    otherwise MANIFEST_CHANGED.
 *  - phase "pre" (no component rental yet): the quote must not be expired (QUOTE_EXPIRED) and the
 *    price/currency must equal the committed one (QUOTE_CHANGED). A new quoteId / expiry with the
 *    same price is a harmless update: ok, with the refreshed terms in `fresh`.
 *  - phase "post" (component rental exists): its amount is fixed by that rental, so a published
 *    price change is irrelevant here; the 402 challenge is checked against the commitment at payment.
 * Legacy rows (no material hash): the C4-P2-1 exact comparison (quote hash + manifestId).
 * UNREACHABLE = could not be checked right now (callers fail closed).
 */
export async function revalidateComponent(
  client: ProtocolClient,
  c: Pick<CatalogComponent, "role" | "providerUrl" | "resourceId" | "durationSec">,
  bound: BoundComponent,
  margins: Margins,
  opts: { now?: number; phase?: "pre" | "post"; ttlSec?: number } = {},
): Promise<Revalidation> {
  const fail = (reason: RevalidationFailure, detail: string): Revalidation => ({ ok: false, reason, detail });
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const versioned = typeof bound.materialHash === "string";
  const res = await client.getResource(c.providerUrl, c.resourceId);
  if (res.status === 0 || res.status >= 500) return fail("UNREACHABLE", `resource HTTP ${res.status}`);
  if (res.status !== 200 || !res.body || typeof res.body !== "object")
    return fail(versioned ? "MANIFEST_CHANGED" : "QUOTE_CHANGED", `resource HTTP ${res.status}`);
  const r = res.body as QuotedResource;
  const composite = isCompositeResource(r);
  if (bound.manifestId !== null) {
    if (!composite) return fail("MANIFEST_CHANGED", "component is no longer a composite");
    if (!versioned && r.manifestId !== bound.manifestId) return fail("MANIFEST_CHANGED", "published manifestId differs from the bound one");
  } else if (composite) return fail("MANIFEST_CHANGED", "component became a composite");
  let ref: ComponentRef;
  let amount: string;
  try {
    amount = priceFor(r, c.durationSec).toString();
    ref = componentRefFor(providerIdOf(c.providerUrl, r.payTo), r, c.role, c.durationSec, amount);
  } catch {
    return fail(versioned ? "MANIFEST_CHANGED" : "QUOTE_CHANGED", "component quote no longer derivable for the bound duration");
  }
  if (!versioned && (quoteHash(ref) !== bound.refHash || ref.quote.resaleAllowed !== true))
    return fail("QUOTE_CHANGED", "component quote differs from the bound one");
  if (versioned && ref.quote.resaleAllowed !== true) return fail("MANIFEST_CHANGED", "resale permission withdrawn");
  let nestedHash: string | null = null;
  if (bound.manifestId !== null) {
    const m = await client.getManifest(c.providerUrl, c.resourceId);
    if (m.status === 0 || m.status >= 500) return fail("UNREACHABLE", `manifest HTTP ${m.status}`);
    const got = m.body as { manifest?: CompositionManifest; nestedManifests?: Record<string, CompositionManifest> } | null;
    const want = versioned ? (r as CompositeResource).manifestId : bound.manifestId;
    if (m.status !== 200 || !got?.manifest || manifestId(got.manifest) !== want)
      return fail("MANIFEST_CHANGED", "served manifest does not hash to the published/bound manifestId");
    const nested: Record<ManifestId, CompositionManifest> = { [want]: got.manifest };
    for (const [id, nm] of Object.entries(got.nestedManifests ?? {})) if (manifestId(nm) === id) nested[id] = nm;
    const v = validateManifest(got.manifest, { ...margins, nestedManifests: nested });
    if (!v.ok) return fail("MANIFEST_CHANGED", `manifest no longer validates: ${v.errors.map((e) => e.code).join(",")}`);
    try {
      nestedHash = manifestHashOf(got.manifest, nested);
    } catch (e) {
      return fail("MANIFEST_CHANGED", (e as Error).message);
    }
  }
  if (!versioned) return { ok: true };
  if (componentMaterialHash(ref, nestedHash) !== bound.materialHash)
    return fail("MANIFEST_CHANGED", "component identity, structure or nested manifest changed (material)");
  const quote = componentQuoteOf(r, componentKey(ref), c.role, c.durationSec, amount, now, opts.ttlSec ?? DEFAULT_QUOTE_TTL_SEC);
  const fresh: Refreshed = {
    ref,
    refHash: quoteHash(ref),
    manifestId: composite ? (r as CompositeResource).manifestId : null,
    nestedManifestHash: nestedHash,
    quote,
  };
  if ((opts.phase ?? "pre") === "post") return { ok: true, fresh };
  if (typeof (r as QuotedResource).quoteExpiresAt === "number" && ((r as QuotedResource).quoteExpiresAt as number) <= now)
    return fail("QUOTE_EXPIRED", "the component's published quote has expired");
  const sameAsset = !bound.asset || (bound.asset.network === quote.asset.network && bound.asset.asaId === quote.asset.asaId);
  if (bound.amount !== undefined && (bound.amount !== amount || !sameAsset))
    return fail("QUOTE_CHANGED", `component price changed (${bound.amount} → ${amount})`);
  return { ok: true, fresh };
}
