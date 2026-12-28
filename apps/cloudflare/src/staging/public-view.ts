// Public read-only demo view of payg-staging (Task A, docs/operations/cf6w-public-demo.md,
// docs/security/payg-staging-public-exposure.md). Pure: no I/O, no clock, no Cloudflare import, so it is
// unit-tested in Node and bundled as is.
//
// What the public sees is a SNAPSHOT, built from the MOCK demo renter's own reads (owner side: the
// seeder's alarm and Access-authenticated dashboard reads) and stored by DemoRenterDO. A public request
// only reads that stored snapshot: it never reaches a provider, never seeds, never arms an alarm and
// never writes (a provider read alone would write: every DO request records last_activity_at).
//
// Every field is copied through an allow-list (never "everything but"), and internal identifiers are
// replaced:
// - rentalId                  -> a stable public alias `demo-<plan step>-<try>` (e.g. demo-campaign-1);
// - requestId / cursor        -> dropped (no pagination in the public view);
// - paymentId                 -> `<alias>-payment`;
// - txId (mock settlement id) -> `mock-tx-<n>`, the same alias for the customer's and the provider's row
//                                of one payment, so the console can still match them;
// - explorerUrl / confirmedRound -> null (MOCK: there is no chain evidence anyway);
// - free-text reasons         -> kept only if they are an UPPER_SNAKE code, else "REDACTED".
// Composition nodes are already renter-safe by the read-model rules (no amounts, txIds, keys, component
// rental ids or URLs below the root); they are still copied field by field, depth- and width-bounded.
import { COMPOSITION_READ_LIMITS, type CompositionNode, READ_MODEL_VERSION, summarize } from "@payg/rental-domain";

export const PUBLIC_SNAPSHOT_VERSION = 1 as const;
/** Public alias of a demo rental. */
export const PUBLIC_ALIAS_RE = /^demo-(cancelled|released|campaign)-[1-9][0-9]?$/;
const CODE_RE = /^[A-Z0-9_]{1,64}$/;
const WORD_RE = /^[A-Za-z0-9_.:/-]{1,64}$/;
const NETWORK_RE = /^[A-Za-z0-9_.:/+=-]{1,80}$/;
const AMOUNT_RE = /^[0-9]{1,20}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const CATEGORIES = ["active", "pending", "ended", "refund", "refused", "unknown"] as const;
const MAX_ITEMS = 16;
const MAX_HISTORY = 16;
const MAX_PAYMENTS = 16;

const code = (v: unknown): string | null => (v == null ? null : typeof v === "string" && CODE_RE.test(v) ? v : "REDACTED");
const word = (v: unknown): string | null => (typeof v === "string" && WORD_RE.test(v) ? v : null);
const amount = (v: unknown): string | null => (typeof v === "string" && AMOUNT_RE.test(v) ? v : null);
const iso = (v: unknown): string | null => (typeof v === "string" && ISO_RE.test(v) ? v : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) ? v : null);
const oneOf = <T extends string>(v: unknown, xs: readonly T[], dflt: T): T => ((xs as readonly unknown[]).includes(v) ? (v as T) : dflt);
const asaId = (v: unknown): string | number | null =>
  typeof v === "number" && Number.isSafeInteger(v) ? v : typeof v === "string" && AMOUNT_RE.test(v) ? v : null;

/** Envelope of one internal read (the shape DemoRenterDO's private readers return). */
export interface ReadResult {
  data?: any;
  error?: { code: string; message: string; retryable?: boolean };
}

export interface PublicSourceRental {
  alias: string | null;
  item: Record<string, unknown>;
  composition: ReadResult | null;
  payments: ReadResult | null;
}

export interface PublicSource {
  publishedAt: string;
  demo: { status: string; startedAt: string; finishedAt: string | null };
  rentals: PublicSourceRental[];
}

export interface PublicSnapshot {
  version: typeof PUBLIC_SNAPSHOT_VERSION;
  publishedAt: string;
  demo: { status: string; startedAt: string | null; finishedAt: string | null; publishedAt: string; note: string };
  items: PublicItem[];
  details: Record<string, { composition: ReadResult; payments: ReadResult }>;
}

export interface PublicItem {
  rentalId: string | null;
  resourceId: string | null;
  durationSec: number | null;
  category: (typeof CATEGORIES)[number];
  state: string | null;
  compositeState: string | null;
  refund: string | null;
  reservation: string | null;
  activation: string | null;
  freshness: "LIVE" | "STALE" | "UNKNOWN";
  reason: string | null;
  createdAt: string | null;
}

export const PUBLIC_NOTE =
  "Public read-only MOCK demo: a snapshot of the staging Worker's own demo renter, published at publishedAt. Rentals were made by the Worker itself with a never-funded MOCK key; nothing touches a blockchain. Internal identifiers are replaced by public aliases.";

export function publicItem(x: Record<string, unknown>, alias: string | null): PublicItem {
  return {
    rentalId: alias,
    resourceId: word(x.resourceId),
    durationSec: int(x.durationSec),
    category: oneOf(x.category, CATEGORIES, "unknown"),
    state: code(x.state),
    compositeState: code(x.compositeState),
    refund: word(x.refund),
    reservation: word(x.reservation),
    activation: word(x.activation),
    freshness: oneOf(x.freshness, ["LIVE", "STALE", "UNKNOWN"] as const, "UNKNOWN"),
    reason: code(x.reason),
    createdAt: iso(x.createdAt),
  };
}

/** One composition node, field by field (CompositionNode), bounded in depth and width. */
export function publicNode(n: any, depth = 0): CompositionNode {
  const kids: any[] = Array.isArray(n?.children) && depth < COMPOSITION_READ_LIMITS.maxDepth ? n.children : [];
  return {
    path: typeof n?.path === "string" && n.path.length <= 256 && /^[a-z0-9_/-]*$/i.test(n.path) ? n.path : "",
    role: word(n?.role),
    resourceId: word(n?.resourceId) ?? "unknown",
    providerId: word(n?.providerId),
    kind: n?.kind === "composite" ? "composite" : "primitive",
    manifestHash: typeof n?.manifestHash === "string" && /^[A-Za-z0-9_:+/=-]{1,128}$/.test(n.manifestHash) ? n.manifestHash : null,
    declared: n?.declared === true,
    acquisition: oneOf(n?.acquisition, ["ACQUIRED", "NOT_ACQUIRED", "UNKNOWN"] as const, "UNKNOWN"),
    rentalStatus: code(n?.rentalStatus),
    lastObservedStatus: code(n?.lastObservedStatus),
    compositeState: code(n?.compositeState),
    paymentStatus: oneOf(
      n?.paymentStatus,
      ["none", "pending", "confirmed", "failed", "unknown", "refund_due", "refunded"] as const,
      "unknown",
    ),
    holdUntil: int(n?.holdUntil),
    activatedAt: int(n?.activatedAt),
    exclusiveUntil: int(n?.exclusiveUntil),
    endedAt: int(n?.endedAt),
    observedAt: int(n?.observedAt),
    freshness: oneOf(n?.freshness, ["LIVE", "STALE", "UNKNOWN"] as const, "UNKNOWN"),
    reason: code(n?.reason),
    completeness: n?.completeness === "COMPLETE" ? "COMPLETE" : "PARTIAL",
    releaseObligations: (Array.isArray(n?.releaseObligations) ? n.releaseObligations : []).slice(0, 16).map((o: any) => ({
      role: word(o?.role),
      state: oneOf(o?.state, ["none", "open", "pending", "done"] as const, "none"),
      evidenceRecorded: o?.evidenceRecorded === true,
    })),
    children: kids.slice(0, COMPOSITION_READ_LIMITS.maxChildren).map((c) => publicNode(c, depth + 1)),
  };
}

function publicError(e: ReadResult["error"]): ReadResult {
  return { error: { code: code(e?.code) ?? "UNAVAILABLE", message: "not available in the public demo snapshot", retryable: false } };
}

export function publicComposition(r: ReadResult | null, alias: string): ReadResult {
  if (!r?.data) return publicError(r?.error);
  const root = publicNode(r.data.root);
  const refund =
    r.data.refund && typeof r.data.refund === "object"
      ? { status: word(r.data.refund.status), amount: amount(r.data.refund.amount) }
      : null;
  return { data: { schemaVersion: READ_MODEL_VERSION, rentalId: alias, root, refund, summary: summarize(root) } };
}

/** `txIds` maps each internal txId to its public alias across the whole snapshot. */
export function publicPayments(r: ReadResult | null, alias: string, txIds: Map<string, string>): ReadResult {
  if (!r?.data) return publicError(r?.error);
  const tx = (v: unknown): string | null => {
    if (typeof v !== "string" || v === "") return null;
    if (!txIds.has(v)) txIds.set(v, `mock-tx-${txIds.size + 1}`);
    return txIds.get(v)!;
  };
  const d = r.data;
  const customer = (Array.isArray(d.customer) ? d.customer : []).slice(0, MAX_PAYMENTS).map((c: any, i: number) => ({
    paymentId: `${alias}-payment${i === 0 ? "" : `-${i + 1}`}`,
    purpose: word(c?.purpose),
    state: word(c?.state),
    settlement: word(c?.settlement),
    amount: amount(c?.amount),
    asaId: asaId(c?.asaId),
    network: typeof c?.network === "string" && NETWORK_RE.test(c.network) ? c.network : null,
    txId: tx(c?.txId),
    reason: code(c?.reason),
    submissionAttempts: int(c?.submissionAttempts),
    createdAt: iso(c?.createdAt),
    updatedAt: iso(c?.updatedAt),
    history: (Array.isArray(c?.history) ? c.history : [])
      .slice(0, MAX_HISTORY)
      .map((h: any) => ({ state: word(h?.state), at: iso(h?.at) })),
  }));
  const p = d.provider ?? {};
  const provider =
    p.freshness === "LIVE"
      ? {
          freshness: "LIVE" as const,
          payments: (Array.isArray(p.payments) ? p.payments : []).slice(0, MAX_PAYMENTS).map((q: any) => ({
            kind: word(q?.kind),
            txId: tx(q?.txId),
            status: word(q?.status),
            amount: amount(q?.amount),
            asaId: asaId(q?.asaId),
            evidenceSource: q?.evidenceSource === "mock" ? "mock" : null,
            confirmation: typeof q?.confirmation === "string" && /^[a-z_]{1,40}$/.test(q.confirmation) ? q.confirmation : null,
            settledAt: int(q?.settledAt) ?? iso(q?.settledAt),
            confirmedRound: null,
            explorerUrl: null,
          })),
        }
      : { freshness: "UNKNOWN" as const, payments: [], reason: code(p.reason) };
  const rf = d.refund ?? {};
  return {
    data: {
      schemaVersion: READ_MODEL_VERSION,
      rentalId: alias,
      customer,
      provider,
      refund: { status: word(rf.status), compositeState: code(rf.compositeState), stage: code(rf.stage) },
      note: "MOCK: txIds are public aliases of mock settlement ids; nothing was sent to a blockchain. Only a 'mock' label means a confirmed mock settlement.",
    },
  };
}

/** The whole public snapshot, from what the owner-side reads returned. */
export function buildPublicSnapshot(src: PublicSource): PublicSnapshot {
  const txIds = new Map<string, string>();
  const items: PublicItem[] = [];
  const details: PublicSnapshot["details"] = {};
  for (const r of src.rentals.slice(0, MAX_ITEMS)) {
    const alias = r.alias !== null && PUBLIC_ALIAS_RE.test(r.alias) ? r.alias : null;
    items.push(publicItem(r.item, alias));
    if (alias)
      details[alias] = { composition: publicComposition(r.composition, alias), payments: publicPayments(r.payments, alias, txIds) };
  }
  return {
    version: PUBLIC_SNAPSHOT_VERSION,
    publishedAt: src.publishedAt,
    demo: {
      status: word(src.demo.status) ?? "unknown",
      startedAt: iso(src.demo.startedAt),
      finishedAt: iso(src.demo.finishedAt),
      publishedAt: src.publishedAt,
      note: PUBLIC_NOTE,
    },
    items,
    details,
  };
}

/** A public dashboard GET (validated by the front, again here). */
export type PublicRoute =
  | { kind: "rentals"; category?: string; limit?: number }
  | { kind: "composition"; rentalId: string }
  | { kind: "payments"; rentalId: string }
  | { kind: "policy" };

export function validPublicRoute(r: unknown): PublicRoute | null {
  const x = r as Record<string, unknown> | null;
  if (!x || typeof x !== "object") return null;
  if (x.kind === "policy") return { kind: "policy" };
  if ((x.kind === "composition" || x.kind === "payments") && typeof x.rentalId === "string" && PUBLIC_ALIAS_RE.test(x.rentalId))
    return { kind: x.kind, rentalId: x.rentalId };
  if (x.kind === "rentals") {
    const category = x.category === undefined ? undefined : String(x.category);
    const limit = x.limit === undefined ? undefined : Number(x.limit);
    if (category !== undefined && !(CATEGORIES as readonly string[]).includes(category)) return null;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) return null;
    return { kind: "rentals", category, limit };
  }
  return null;
}

/**
 * Answer one public route from a stored snapshot (null: nothing published yet). Returns the dashboard
 * envelope. `policy` is the static MOCK policy summary (no snapshot needed).
 */
export function answerPublic(route: PublicRoute, snap: PublicSnapshot | null, policy: unknown): { status: number; body: unknown } {
  const MODE = "MOCK";
  const ok = (data: unknown) => ({ status: 200, body: { ok: true, mode: MODE, data } });
  if (route.kind === "policy") return ok(policy);
  if (route.kind === "rentals") {
    const all = snap?.items ?? [];
    const items = (route.category ? all.filter((x) => x.category === route.category) : all).slice(0, route.limit ?? 20);
    const counts: Record<string, number> = {};
    for (const x of items) counts[x.category] = (counts[x.category] ?? 0) + 1;
    return ok({
      schemaVersion: READ_MODEL_VERSION,
      items,
      nextCursor: null,
      counts,
      demo: snap?.demo ?? {
        status: "not_published",
        startedAt: null,
        finishedAt: null,
        publishedAt: null,
        note: "Public read-only MOCK demo: no snapshot has been published yet (the owner publishes it from the protected dashboard).",
      },
    });
  }
  const d = snap?.details[route.rentalId];
  if (!d)
    return { status: 404, body: { ok: false, mode: MODE, code: "NOT_FOUND", message: "no such public demo rental", retryable: false } };
  const r = route.kind === "composition" ? d.composition : d.payments;
  return r.error ? { status: 200, body: { ok: false, mode: MODE, ...r.error } } : ok(r.data);
}
