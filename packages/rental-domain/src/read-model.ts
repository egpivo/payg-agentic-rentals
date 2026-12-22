// Task 011 Phase 1A: the renter-facing READ MODEL shared by the composite `/composition` endpoint,
// the MCP read tools and (later) the dashboard and MCP Apps views. One definition of what a
// composition node is, what each status means and which fields a renter may see.
//
// Four separate facts per node, never conflated:
//   1. declared   — the component exists in the manifest (`declared: true` always for a child).
//   2. acquired   — the composite holds a rental for it (`acquisition`); a manifest entry alone is
//                   NEVER an acquisition.
//   3. observed   — the most recent state the composite observed (`rentalStatus`, `observedAt`).
//   4. confirmed  — whether that observation is fresh (`freshness`): LIVE (read now from the
//                   provider), STALE (last stored observation; the provider did not answer now) or
//                   UNKNOWN (nothing observable). A failed lookup never upgrades a state.
//
// Disclosure (docs/architecture/rental-visibility.md): nodes below the root carry NO amounts, NO
// txIds, NO renterKeys/tokens, NO component rental ids and NO provider URLs. The customer's own
// payments and refund appear only on the root (the renter's own rental). No I/O in this file.
import { z } from "zod";

export const READ_MODEL_VERSION = 1 as const;

/** Hard limits on a composition read (in addition to the manifest limits MAX_DEPTH etc.). */
export const COMPOSITION_READ_LIMITS = Object.freeze({
  /** Recursion depth accepted on the header (root = 0). Manifests allow MAX_DEPTH = 2. */
  maxDepth: 4,
  /** Children per node accepted from a downstream response. */
  maxChildren: 16,
  /** Per downstream request. */
  requestTimeoutMs: 2_000,
  /** Whole query, propagated downstream as a shrinking budget. */
  totalBudgetMs: 6_000,
});

export const Freshness = z.enum(["LIVE", "STALE", "UNKNOWN"]);
export type Freshness = z.infer<typeof Freshness>;

/** Payment status of a node as the renter may see it: a category, never an amount or txId. */
export const NodePaymentStatus = z.enum(["none", "pending", "confirmed", "failed", "unknown", "refund_due", "refunded"]);
export type NodePaymentStatus = z.infer<typeof NodePaymentStatus>;

export const ObligationView = z.strictObject({
  /** Role of the component the obligation is about (release), or null (customer refund). */
  role: z.string().max(64).nullable(),
  state: z.enum(["none", "open", "pending", "done"]),
  /** Whether verifiable evidence is recorded. The evidence string itself stays with the provider. */
  evidenceRecorded: z.boolean(),
});
export type ObligationView = z.infer<typeof ObligationView>;

const Ts = z.number().int().nullable();

export interface CompositionNode {
  /** Role path from the root ("" for the root, "event", "event/av"). */
  path: string;
  role: string | null;
  resourceId: string;
  /** Public provider identity (manifest providerId); null when not known. */
  providerId: string | null;
  kind: "primitive" | "composite";
  /** Material manifest hash bound at reservation (composites only). */
  manifestHash: string | null;
  declared: boolean;
  acquisition: "ACQUIRED" | "NOT_ACQUIRED" | "UNKNOWN";
  /**
   * Provider rental state read NOW (HELD/SETTLING/ACTIVE/ENDED/EXPIRED…). "UNKNOWN" whenever the
   * node is not LIVE; null when nothing was acquired. Never carries a stale value.
   */
  rentalStatus: string | null;
  /** The last state actually observed (LIVE: same as rentalStatus; STALE: the stored observation). */
  lastObservedStatus: string | null;
  /** Internal composite state (ACQUIRING/DEGRADED/REFUND_DUE…), composites only. */
  compositeState: string | null;
  paymentStatus: NodePaymentStatus;
  holdUntil: number | null;
  activatedAt: number | null;
  exclusiveUntil: number | null;
  endedAt: number | null;
  observedAt: number | null;
  freshness: Freshness;
  /** Why the node is not LIVE (DOWNSTREAM_TIMEOUT, DOWNSTREAM_UNAVAILABLE, INVALID_RESPONSE…). */
  reason: string | null;
  /** PARTIAL when this node or any descendant is not LIVE or not acquired while expected. */
  completeness: "COMPLETE" | "PARTIAL";
  releaseObligations: ObligationView[];
  children: CompositionNode[];
}

export const CompositionNodeSchema: z.ZodType<CompositionNode> = z.lazy(() =>
  z.strictObject({
    path: z.string().max(256),
    role: z.string().max(64).nullable(),
    resourceId: z.string().min(1).max(128),
    providerId: z.string().max(256).nullable(),
    kind: z.enum(["primitive", "composite"]),
    manifestHash: z.string().max(128).nullable(),
    declared: z.boolean(),
    acquisition: z.enum(["ACQUIRED", "NOT_ACQUIRED", "UNKNOWN"]),
    rentalStatus: z.string().max(32).nullable(),
    lastObservedStatus: z.string().max(32).nullable(),
    compositeState: z.string().max(32).nullable(),
    paymentStatus: NodePaymentStatus,
    holdUntil: Ts,
    activatedAt: Ts,
    exclusiveUntil: Ts,
    endedAt: Ts,
    observedAt: Ts,
    freshness: Freshness,
    reason: z.string().max(64).nullable(),
    completeness: z.enum(["COMPLETE", "PARTIAL"]),
    releaseObligations: z.array(ObligationView).max(COMPOSITION_READ_LIMITS.maxChildren),
    children: z.array(CompositionNodeSchema).max(COMPOSITION_READ_LIMITS.maxChildren),
  }),
);

/** Customer refund of the renter's OWN rental (root only). */
export const RefundView = z.strictObject({
  /** none | owed (REFUND_DUE / unsent) | submitted (REFUND_PENDING with a txId) | refunded (verified). */
  status: z.enum(["none", "owed", "submitted", "refunded"]),
  amount: z.string().nullable(),
  evidenceRecorded: z.boolean(),
});
export type RefundView = z.infer<typeof RefundView>;

/** GET /rentals/:id/composition response. */
export const CompositionResponse = z.strictObject({
  schemaVersion: z.literal(READ_MODEL_VERSION),
  mode: z.string().max(16),
  rentalId: z.string().min(1).max(128),
  root: CompositionNodeSchema,
  refund: RefundView.nullable(),
  generatedAt: z.number().int(),
});
export type CompositionResponse = z.infer<typeof CompositionResponse>;

/** Provider payment status (rental-server payment_events.status) → renter category. */
export function paymentCategory(statuses: readonly string[]): NodePaymentStatus {
  if (statuses.length === 0) return "none";
  // The activation payment decides; a later refund status overrides it.
  if (statuses.includes("refunded")) return "refunded";
  if (statuses.includes("refund_due")) return "refund_due";
  if (statuses.includes("confirmed")) return "confirmed";
  if (statuses.includes("settling")) return "pending";
  if (statuses.includes("unknown")) return "unknown";
  if (statuses.every((s) => s === "failed")) return "failed";
  return "unknown";
}

/** Composite component payment status (ComponentPaymentStatus) → renter category. */
export function componentPaymentCategory(s: string | null | undefined): NodePaymentStatus {
  switch (s) {
    case "confirmed":
      return "confirmed";
    case "settling":
      return "pending";
    case "failed":
      return "failed";
    case "none":
      return "none";
    default:
      return "unknown";
  }
}

/** A primitive provider view → node (used for leaves, and for a primitive root in the MCP). */
export function primitiveNode(
  v: {
    resourceId: string;
    state: string;
    holdUntil: number | null;
    activatedAt: number | null;
    exclusiveUntil: number | null;
    endedAt: number | null;
    payments: readonly { status: string }[];
  },
  at: { path: string; role: string | null; providerId: string | null; observedAt: number },
): CompositionNode {
  return {
    path: at.path,
    role: at.role,
    resourceId: v.resourceId,
    providerId: at.providerId,
    kind: "primitive",
    manifestHash: null,
    declared: true,
    acquisition: "ACQUIRED",
    rentalStatus: v.state,
    lastObservedStatus: v.state,
    compositeState: null,
    paymentStatus: paymentCategory(v.payments.map((p) => p.status)),
    holdUntil: v.holdUntil,
    activatedAt: v.activatedAt,
    exclusiveUntil: v.exclusiveUntil,
    endedAt: v.endedAt,
    observedAt: at.observedAt,
    freshness: "LIVE",
    reason: null,
    completeness: "COMPLETE",
    releaseObligations: [],
    children: [],
  };
}

/** Rewrites paths under a new parent path (a downstream root becomes a child). */
export function rebase(n: CompositionNode, path: string, role: string | null): CompositionNode {
  const children = n.children.map((c) => rebase(c, `${path}/${c.role ?? "?"}`, c.role));
  return { ...n, path, role, children };
}

/** PARTIAL if the node or any descendant is not LIVE, or an acquired-expected child is missing. */
export function completenessOf(n: Pick<CompositionNode, "freshness" | "acquisition" | "children">): "COMPLETE" | "PARTIAL" {
  if (n.freshness !== "LIVE" || n.acquisition === "UNKNOWN") return "PARTIAL";
  return n.children.every((c) => c.completeness === "COMPLETE") ? "COMPLETE" : "PARTIAL";
}

/** Summary counts for UIs: how many leaves are usable, pending, unknown. */
export function summarize(root: CompositionNode) {
  const leaves: CompositionNode[] = [];
  const walk = (n: CompositionNode) => (n.children.length === 0 ? leaves.push(n) : n.children.forEach(walk));
  walk(root);
  const active = leaves.filter((l) => l.rentalStatus === "ACTIVE" && l.freshness === "LIVE").length;
  const unknown = leaves.filter((l) => l.freshness !== "LIVE" || l.acquisition !== "ACQUIRED").length;
  // Task 011 Phase 1C: provider counts computed here, so no interface (agent or dashboard) counts on its own.
  const all: CompositionNode[] = [];
  const every = (n: CompositionNode) => {
    all.push(n);
    n.children.forEach(every);
  };
  every(root);
  const ids = (kind?: CompositionNode["kind"]) =>
    new Set(all.filter((n) => n.providerId !== null && (kind === undefined || n.kind === kind)).map((n) => n.providerId)).size;
  const providers = {
    total: ids(),
    composite: ids("composite"),
    primitive: ids("primitive"),
    unidentified: all.filter((n) => n.providerId === null).length,
  };
  return { leaves: leaves.length, activeLive: active, notConfirmed: unknown, providers };
}
