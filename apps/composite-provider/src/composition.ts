// Task 011 Phase 1A: GET /rentals/:id/composition — the renter-facing, READ-ONLY recursive view of
// a composite rental (read model: packages/rental-domain/src/read-model.ts; disclosure rules:
// docs/architecture/rental-visibility.md).
//
// - Authorization: the stock renterKey check (RentalService.view → 401 without a key, 404 for a
//   wrong key or an unknown rental, identical bodies: no existence leak). agentRef and rentalId
//   alone never authorize.
// - Downstream: the composite reads each component with ITS OWN credentials (the component
//   renterKey it stored at reservation) from the provider URL bound in its own catalogue. Nothing
//   from the request selects a URL. Downstream credentials, txIds, amounts and component rental
//   ids never appear in the response.
// - Bounded: depth header (≤ COMPOSITION_READ_LIMITS.maxDepth), per-request timeout, and a total
//   budget that shrinks as it is propagated downstream. Children are read in parallel.
// - Failure is visible, never optimistic: a component that cannot be read now keeps its last
//   stored observation (STALE) or is UNKNOWN; it is never reported ACTIVE because a lookup failed.
// - Read-only: no store writes, no payment, no token rotation, no release. The only state change
//   reachable is the provider's lazy, time-driven HELD→EXPIRED / ACTIVE→ENDED transition inside
//   RentalService.view, which happens on ANY read at that time and is not caused by this endpoint.
import {
  COMPOSITION_READ_LIMITS,
  type CompositionNode,
  CompositionResponse,
  completenessOf,
  componentPaymentCategory,
  type ObligationView,
  paymentCategory,
  primitiveNode,
  READ_MODEL_VERSION,
  type RefundView,
  rebase,
} from "@payg/rental-domain";
import { type Clock, fail, type HttpResult, type Logger, ok } from "@payg/rental-server";
import { z } from "zod";
import type { CatalogEntry } from "./catalog.ts";
import type { ProtocolClient, Reply } from "./client.ts";
import type { CompositeProtocol } from "./protocol.ts";
import type { CompositeStore, Link } from "./store.ts";

export const DEPTH_HEADER = "X-PAYG-Composition-Depth";
export const BUDGET_HEADER = "X-PAYG-Composition-Budget-Ms";
/** Budget kept back per level for the child's own response and the parent's assembly. */
const CHILD_MARGIN_MS = 750;

export interface CompositionDeps {
  protocol: CompositeProtocol;
  store: CompositeStore;
  catalog: Map<string, CatalogEntry>;
  client: ProtocolClient;
  clock: Clock;
  log: Logger;
  providerId: string;
}

/** Parses the recursion headers; null = malformed. */
export function readLimits(depthH: string | undefined, budgetH: string | undefined): { depth: number; budgetMs: number } | null {
  const L = COMPOSITION_READ_LIMITS;
  const depth = depthH === undefined ? 0 : /^[0-9]{1,2}$/.test(depthH) ? Number(depthH) : Number.NaN;
  const budget = budgetH === undefined ? L.totalBudgetMs : /^[0-9]{1,6}$/.test(budgetH) ? Number(budgetH) : Number.NaN;
  if (!Number.isInteger(depth) || !Number.isInteger(budget)) return null;
  return { depth, budgetMs: Math.min(budget, L.totalBudgetMs) };
}

// Minimal shape of a primitive provider view we rely on (validated; anything else → UNKNOWN).
const PrimitiveView = z.object({
  resourceId: z.string().min(1).max(128),
  state: z.string().min(1).max(32),
  holdUntil: z.number().int().nullable(),
  activatedAt: z.number().int().nullable(),
  exclusiveUntil: z.number().int().nullable(),
  endedAt: z.number().int().nullable(),
  payments: z.array(z.object({ status: z.string().max(32) })).max(64),
});

export async function readComposition(
  d: CompositionDeps,
  rentalId: string,
  renterKey: string | undefined,
  limits: { depth: number; budgetMs: number },
): Promise<HttpResult> {
  if (limits.depth > COMPOSITION_READ_LIMITS.maxDepth) return fail(422, "COMPOSITION_TOO_DEEP", "composition depth limit exceeded");
  const v = d.protocol.view(rentalId, renterKey);
  if (v.status !== 200) return v; // 401 / 404 exactly as GET /rentals/:id
  const body = v.body as Record<string, any>;
  const now = d.clock();
  const deadline = Date.now() + limits.budgetMs;
  const l = d.store.get(rentalId);
  const entry = d.catalog.get(String(body.resourceId));
  const comp = body.composite as Record<string, any> | undefined;

  const releases: ObligationView[] = (comp?.releases ?? []).map((r: any) => ({
    role: typeof r.role === "string" ? r.role : null,
    state: r.state,
    evidenceRecorded: typeof r.evidence === "string" && r.evidence.length > 0,
  }));

  const children: CompositionNode[] = await Promise.all(
    (entry?.components ?? []).map((c) => {
      const link = l?.links.find((x) => x.key === c.key) ?? null;
      return childNode(d, l?.rec ?? null, c, link, `${c.role}`, limits.depth + 1, deadline);
    }),
  );

  const root: CompositionNode = {
    path: "",
    role: null,
    resourceId: String(body.resourceId),
    providerId: d.providerId,
    kind: "composite",
    manifestHash: typeof comp?.manifestHash === "string" ? comp.manifestHash : (entry?.manifestHash ?? null),
    declared: true,
    acquisition: "ACQUIRED",
    rentalStatus: typeof body.state === "string" ? body.state : null,
    lastObservedStatus: typeof body.state === "string" ? body.state : null,
    compositeState: typeof comp?.state === "string" ? comp.state : null,
    paymentStatus: paymentCategory(((body.payments ?? []) as { status: string }[]).map((p) => p.status)),
    holdUntil: body.holdUntil ?? null,
    activatedAt: body.activatedAt ?? null,
    exclusiveUntil: body.exclusiveUntil ?? null,
    endedAt: body.endedAt ?? null,
    observedAt: now,
    freshness: "LIVE",
    reason: typeof body.error === "string" ? body.error : null,
    completeness: "COMPLETE",
    releaseObligations: releases,
    children,
  };
  root.completeness = completenessOf(root);

  const refund: RefundView | null = comp?.refund
    ? {
        status: comp.refund.status,
        amount: comp.refund.status === "none" ? null : String(comp.refund.liability ?? "0") === "0" ? null : String(comp.refund.liability),
        evidenceRecorded: comp.refund.status === "refunded",
      }
    : null;

  const out = { schemaVersion: READ_MODEL_VERSION, mode: String(body.mode ?? "MOCK"), rentalId, root, refund, generatedAt: now };
  // Self-check: the response must satisfy the shared schema (fails closed, never half-valid).
  const checked = CompositionResponse.safeParse(out);
  if (!checked.success) {
    d.log.warn("composition.invalid_self_view", { rentalId });
    return fail(500, "INTERNAL", "composition view could not be built");
  }
  return ok(200, checked.data);
}

async function childNode(
  d: CompositionDeps,
  rec: { components: { key: string; observed: any; paymentStatus: string }[] } | null,
  c: CatalogEntry["components"][number],
  link: Link | null,
  path: string,
  depth: number,
  deadline: number,
): Promise<CompositionNode> {
  const isComposite = c.ref.declared.depth > 0 || !!link?.boundManifestId;
  const h = rec?.components.find((x) => x.key === c.key) ?? null;
  const base: CompositionNode = {
    path,
    role: c.role,
    resourceId: c.resourceId,
    providerId: c.providerId,
    kind: isComposite ? "composite" : "primitive",
    manifestHash: null,
    declared: true,
    acquisition: "NOT_ACQUIRED",
    rentalStatus: null,
    lastObservedStatus: null,
    compositeState: null,
    paymentStatus: componentPaymentCategory(h?.paymentStatus ?? "none"),
    holdUntil: null,
    activatedAt: null,
    exclusiveUntil: null,
    endedAt: null,
    observedAt: null,
    freshness: "LIVE",
    reason: null,
    completeness: "COMPLETE",
    releaseObligations: [],
    children: [],
  };
  // Declared but not acquired (no component rental held): known locally, nothing to fetch.
  if (!link?.componentRentalId) return base;
  base.acquisition = "ACQUIRED";

  // A primitive gets the per-request bound. A composite child gets the remaining budget minus a
  // margin, and is told that smaller budget: its own downstream reads time out first, so a slow
  // leaf shows up AT the leaf (DOWNSTREAM_TIMEOUT there), not as a timeout of the whole subtree.
  const remaining = deadline - Date.now();
  let reply: Reply | null = null;
  if (depth <= COMPOSITION_READ_LIMITS.maxDepth && remaining > 0) {
    reply = isComposite
      ? await d.client.composition(
          link.providerUrl,
          link.componentRentalId,
          link.renterKey,
          { depth, budgetMs: Math.max(0, remaining - CHILD_MARGIN_MS) },
          remaining,
        )
      : await d.client.view(
          link.providerUrl,
          link.componentRentalId,
          link.renterKey,
          Math.min(COMPOSITION_READ_LIMITS.requestTimeoutMs, remaining),
        );
  }
  const now = d.clock();
  if (reply && reply.status === 200) {
    if (isComposite) {
      const r = CompositionResponse.safeParse(reply.body);
      if (r.success) {
        // The downstream root becomes this child. Its refund is the composite's own business
        // (category C) and is dropped; identity fields come from OUR catalogue, not the response.
        const n = rebase(r.data.root, path, c.role);
        return { ...n, resourceId: c.resourceId, providerId: c.providerId, declared: true, acquisition: "ACQUIRED" };
      }
      return fallback(base, h, "INVALID_RESPONSE");
    }
    const p = PrimitiveView.safeParse(reply.body);
    if (p.success && p.data.resourceId === c.resourceId)
      return primitiveNode(p.data, { path, role: c.role, providerId: c.providerId, observedAt: now });
    return fallback(base, h, "INVALID_RESPONSE");
  }
  const reason = !reply
    ? depth > COMPOSITION_READ_LIMITS.maxDepth
      ? "DEPTH_LIMIT"
      : "BUDGET_EXHAUSTED"
    : reply.status === 0
      ? /timeout|abort/i.test(String(reply.body?.message ?? ""))
        ? "DOWNSTREAM_TIMEOUT"
        : "DOWNSTREAM_UNAVAILABLE"
      : `DOWNSTREAM_HTTP_${reply.status}`;
  return fallback(base, h, reason);
}

/** Last stored observation (STALE) or nothing (UNKNOWN). Never upgrades a state. */
function fallback(base: CompositionNode, h: { observed: any } | null, reason: string): CompositionNode {
  const o = h?.observed as {
    state?: string;
    holdUntil?: number | null;
    exclusiveUntil?: number | null;
    at?: number;
    compositeState?: string;
  } | null;
  const observable = o && typeof o.state === "string" && o.state !== "UNOBSERVABLE";
  const n: CompositionNode = {
    ...base,
    // Not read now: the current state is UNKNOWN, whatever was observed before.
    rentalStatus: "UNKNOWN",
    lastObservedStatus: observable ? o.state! : null,
    compositeState: observable && typeof o.compositeState === "string" ? o.compositeState : null,
    holdUntil: observable ? (o.holdUntil ?? null) : null,
    exclusiveUntil: observable ? (o.exclusiveUntil ?? null) : null,
    observedAt: observable && typeof o.at === "number" ? o.at : null,
    freshness: observable ? "STALE" : "UNKNOWN",
    reason: reason.slice(0, 64),
    completeness: "PARTIAL",
  };
  return n;
}
