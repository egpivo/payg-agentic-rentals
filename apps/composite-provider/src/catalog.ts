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
}

export interface CatalogEntry {
  resource: CompositeResource;
  manifest: CompositionManifest;
  /** Every verified manifest below this one, by manifestId (served to the next level up). */
  nestedManifests: Record<ManifestId, CompositionManifest>;
  components: CatalogComponent[];
}

export interface Margins {
  settleSafetySec: number;
  activationBudgetSec: number;
  skewSec: number;
}

/** Operation names exposed by a composite: "<role>/<component operation>" (recursive for nested composites). */
export const OP_SEPARATOR = "/";

export function selfProviderId(cfg: Pick<CompositeInstance, "publicUrl" | "payTo">) {
  return providerIdOf(cfg.publicUrl, cfg.payTo);
}

export async function discover(cfg: CompositeInstance, client: ProtocolClient, margins: Margins): Promise<Map<string, CatalogEntry>> {
  const selfId = selfProviderId(cfg);
  const out = new Map<string, CatalogEntry>();
  for (const rc of cfg.resources) {
    const nested: Record<ManifestId, CompositionManifest> = {};
    const components: CatalogComponent[] = [];
    for (const c of rc.components) {
      const res = await client.getResource(c.providerUrl, c.resourceId);
      if (res.status !== 200) throw new DiscoveryError(`${rc.resourceId}/${c.role}: component resource unavailable (HTTP ${res.status})`);
      const r = res.body as Resource;
      let amount: bigint;
      try {
        amount = priceFor(r, c.durationSec);
      } catch {
        throw new DiscoveryError(`${rc.resourceId}/${c.role}: no ${c.durationSec}s price tier at the component provider`);
      }
      const providerId = providerIdOf(c.providerUrl, r.payTo);
      if (isCompositeResource(r)) {
        const m = await client.getManifest(c.providerUrl, c.resourceId);
        const got = m.body as { manifest?: CompositionManifest; nestedManifests?: Record<string, CompositionManifest> } | null;
        if (m.status !== 200 || !got?.manifest || manifestId(got.manifest) !== r.manifestId)
          throw new DiscoveryError(`${rc.resourceId}/${c.role}: nested manifest missing or not matching its manifestId`);
        nested[r.manifestId] = got.manifest;
        for (const [id, nm] of Object.entries(got.nestedManifests ?? {})) if (manifestId(nm) === id) nested[id] = nm;
      }
      const ref = componentRefFor(providerId, r, c.role, c.durationSec, amount.toString());
      components.push({
        key: componentKey(ref),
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
      });
    }
    const manifest: CompositionManifest = {
      version: 1,
      providerId: selfId,
      resourceId: rc.resourceId,
      components: components.map((c) => c.ref),
      price: rc.price,
      durationSec: rc.durationSec,
      settlement: "back_to_back",
    };
    const ctx = { ...margins, nestedManifests: nested };
    const v = validateManifest(manifest, ctx);
    if (!v.ok) throw new DiscoveryError(`${rc.resourceId}: invalid manifest: ${v.errors.map((e) => `${e.code}@${e.path}`).join(", ")}`);
    // The customer hold must nest inside every component hold (N3).
    const minHold = Math.min(...components.map((c) => c.holdSec));
    const holdSec = Math.min(rc.holdSec, minHold - (margins.settleSafetySec + margins.activationBudgetSec));
    if (holdSec <= margins.settleSafetySec)
      throw new DiscoveryError(`${rc.resourceId}: component holds too short for a nested customer hold`);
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
    out.set(rc.resourceId, { resource, manifest, nestedManifests: nested, components });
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

export type RevalidationFailure = "MANIFEST_CHANGED" | "QUOTE_CHANGED" | "UNREACHABLE";
export type Revalidation = { ok: true } | { ok: false; reason: RevalidationFailure; detail: string };

/**
 * Re-discover ONE component through the ordinary protocol and check that it still matches what
 * was validated and bound: same quote hash and, for a composite component, the same manifestId,
 * a manifest that hashes to it and still validates (depth / component / leaf limits, resale).
 * UNREACHABLE = could not be checked right now (callers fail closed); anything else = changed.
 */
export async function revalidateComponent(
  client: ProtocolClient,
  c: Pick<CatalogComponent, "role" | "providerUrl" | "resourceId" | "durationSec">,
  bound: { refHash: string; manifestId: ManifestId | null },
  margins: Margins,
): Promise<Revalidation> {
  const fail = (reason: RevalidationFailure, detail: string): Revalidation => ({ ok: false, reason, detail });
  const res = await client.getResource(c.providerUrl, c.resourceId);
  if (res.status === 0 || res.status >= 500) return fail("UNREACHABLE", `resource HTTP ${res.status}`);
  if (res.status !== 200 || !res.body || typeof res.body !== "object") return fail("QUOTE_CHANGED", `resource HTTP ${res.status}`);
  const r = res.body as Resource;
  const composite = isCompositeResource(r);
  if (bound.manifestId !== null) {
    if (!composite || r.manifestId !== bound.manifestId) return fail("MANIFEST_CHANGED", "published manifestId differs from the bound one");
  } else if (composite) return fail("MANIFEST_CHANGED", "component became a composite");
  let ref: ComponentRef;
  try {
    const amount = priceFor(r, c.durationSec);
    ref = componentRefFor(providerIdOf(c.providerUrl, r.payTo), r, c.role, c.durationSec, amount.toString());
  } catch {
    return fail("QUOTE_CHANGED", "component quote no longer derivable");
  }
  if (quoteHash(ref) !== bound.refHash || ref.quote.resaleAllowed !== true)
    return fail("QUOTE_CHANGED", "component quote differs from the bound one");
  if (bound.manifestId === null) return { ok: true };
  const m = await client.getManifest(c.providerUrl, c.resourceId);
  if (m.status === 0 || m.status >= 500) return fail("UNREACHABLE", `manifest HTTP ${m.status}`);
  const got = m.body as { manifest?: CompositionManifest; nestedManifests?: Record<string, CompositionManifest> } | null;
  if (m.status !== 200 || !got?.manifest || manifestId(got.manifest) !== bound.manifestId)
    return fail("MANIFEST_CHANGED", "served manifest does not hash to the bound manifestId");
  const nested: Record<ManifestId, CompositionManifest> = {};
  for (const [id, nm] of Object.entries(got.nestedManifests ?? {})) if (manifestId(nm) === id) nested[id] = nm;
  const v = validateManifest(got.manifest, { ...margins, nestedManifests: nested });
  if (!v.ok) return fail("MANIFEST_CHANGED", `bound manifest no longer validates: ${v.errors.map((e) => e.code).join(",")}`);
  return { ok: true };
}
