// Chain-independent composition domain (Task 007.1, Gate C1).
// Source of truth: docs/architecture/composition-domain-spec.md. Pure functions only: no I/O,
// no HTTP, no chain, no clocks (callers pass `now`). Money is integer base units (BigInt) only.
// Generic vocabulary only: a component's `role` is a free label and is never interpreted.

import { createHash } from "node:crypto";
import { DomainError, type Rental, type RentalState, type Resource } from "./index.ts";

// Limits (M15): MVP configuration defaults, not fundamental protocol limits.
export interface CompositionLimits {
  maxDepth: number;
  maxComponents: number;
  maxLeaves: number;
}
export const MAX_DEPTH = 2;
export const MAX_COMPONENTS = 8;
export const MAX_LEAVES = 16;
export const DEFAULT_COMPOSITION_LIMITS: Readonly<CompositionLimits> = Object.freeze({
  maxDepth: MAX_DEPTH,
  maxComponents: MAX_COMPONENTS,
  maxLeaves: MAX_LEAVES,
});
export const U64_MAX = (1n << 64n) - 1n;

// ---------------------------------------------------------------------------------------------
// Types (spec §2)
// ---------------------------------------------------------------------------------------------

/** Stable provider identity: normalizedBaseUrl + "#" + payTo. Never a role name. */
export type ProviderId = string;
/** sha256(canonicalJson(canonicalManifest(m))), lower-case hex. */
export type ManifestId = string;

export interface ComponentQuote {
  durationSec: number;
  /** Base units, decimal string. */
  amount: string;
  holdSec: number;
  payTo: string;
  /**
   * Explicit provider authorization to compose/resell/proxy this resource (spec §8, item c).
   * Holding an ordinary rental never implies it. Absent = false; validateManifest refuses.
   */
  resaleAllowed?: boolean;
}

export interface ComponentRef {
  providerId: ProviderId;
  /** The same resourceId under two providers is two components. */
  resourceId: string;
  /** Free configuration label; never interpreted by the domain. */
  role: string;
  quote: ComponentQuote;
  /** Declared by the component's provider (unverifiable, spec §4.2). Leaf: depth 0, path []. `leaves` defaults to 1. */
  declared: { depth: number; compositionPath: ProviderId[]; leaves?: number; manifestId?: ManifestId };
}

export interface CompositionManifest {
  version: 1;
  providerId: ProviderId;
  resourceId: string;
  components: ComponentRef[];
  price: string;
  durationSec: number;
  settlement: "back_to_back";
}

/** A composite is a Resource (same abstraction) plus its composition binding. */
export interface CompositeResource extends Resource {
  kind: "composite";
  manifestId: ManifestId;
  depth: number;
  /** This provider id followed by every composite provider id below it (007.1 interpretation). */
  compositionPath: ProviderId[];
  leaves: number;
  disclosure?: { roles: string[] };
}

export type CompositeState =
  | "HELD"
  | "REFUSED"
  | "EXPIRED"
  | "SETTLING"
  | "UNKNOWN"
  | "ACQUIRING"
  | "ACTIVE"
  | "DEGRADED"
  | "ENDED"
  | "REFUND_DUE"
  | "REFUND_PENDING"
  | "REFUNDED"
  /**
   * LEGACY (C3-P2-2, superseded by C3-F2): no longer entered. A record persisted in it is moved to
   * REFUND_DUE by RECOVERY_RESOLVED; its release obligations are kept and tracked per component.
   */
  | "RECOVERY_REQUIRED";

export const COMPOSITE_STATES: readonly CompositeState[] = [
  "HELD",
  "REFUSED",
  "EXPIRED",
  "SETTLING",
  "UNKNOWN",
  "ACQUIRING",
  "ACTIVE",
  "DEGRADED",
  "ENDED",
  "REFUND_DUE",
  "REFUND_PENDING",
  "REFUNDED",
  "RECOVERY_REQUIRED",
];
export const TERMINAL_COMPOSITE_STATES: readonly CompositeState[] = ["REFUSED", "EXPIRED", "ENDED", "REFUNDED"];

/** This composite's payment to a component (layer D view). Anything but "confirmed" is not backing. */
export type ComponentPaymentStatus = "none" | "settling" | "unknown" | "confirmed" | "failed";

export interface ComponentObservation {
  state: RentalState | "UNOBSERVABLE";
  holdUntil: number | null;
  exclusiveUntil: number | null;
  /** Observation time (caller clock). */
  at: number;
}

export interface ComponentHolding {
  key: string;
  /** Stable per (compositeRentalId, key): K3. */
  requestId: string;
  rentalId: string | null;
  observed: ComponentObservation | null;
  paymentRef: string | null;
  /** Added in 007.1 (interpretation): B1 needs a confirmed payment per component. */
  paymentStatus: ComponentPaymentStatus;
}

export interface Obligation {
  id: string;
  kind: "release_component" | "refund_customer";
  target: string;
  amount?: string;
  state: "open" | "pending" | "done";
  evidence: string | null;
}

export interface CompositeRental {
  rentalId: string;
  manifestId: ManifestId;
  /** Customer price bound from the manifest at reservation (base units). Added in 007.1 for F6/M8. */
  price: string;
  state: CompositeState;
  holdUntil: number | null;
  exclusiveUntil: number | null;
  components: ComponentHolding[];
  obligations: Obligation[];
  customerPaymentTxId: string | null;
  refundTxId: string | null;
  /** Refund txids abandoned only with evidence they cannot settle (owner-approved, spec §8). */
  supersededRefundTxIds?: { txId: string; evidence: string }[];
}

export interface TimeMargins {
  settleSafetySec: number;
  activationBudgetSec: number;
  skewSec: number;
}

// ---------------------------------------------------------------------------------------------
// Money (M2): integer base units only, never Number arithmetic.
// ---------------------------------------------------------------------------------------------

const AMOUNT_RE = /^(0|[1-9][0-9]*)$/;

export function isValidAmount(s: unknown): s is string {
  return typeof s === "string" && AMOUNT_RE.test(s) && BigInt(s) <= U64_MAX;
}

export function parseAmount(s: string): bigint {
  if (!isValidAmount(s)) throw new DomainError("INVALID_AMOUNT", "amount must be a u64 decimal string");
  return BigInt(s);
}

function isPositiveSafeInt(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}

/** Structural Algorand address check (syntax only): 58 chars of RFC 4648 base32 upper-case. */
export function isAlgorandAddressSyntax(s: unknown): boolean {
  return typeof s === "string" && /^[A-Z2-7]{58}$/.test(s);
}

// ---------------------------------------------------------------------------------------------
// Identity (P1, M22) and canonical form (M1)
// ---------------------------------------------------------------------------------------------

const DEFAULT_PORTS: Record<string, string> = { "http:": "80", "https:": "443" };

export function providerIdOf(baseUrl: string, payTo: string): ProviderId {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new DomainError("INVALID_PROVIDER_URL", "base URL must be absolute");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new DomainError("INVALID_PROVIDER_URL", "http(s) only");
  if (typeof payTo !== "string" || payTo.length === 0) throw new DomainError("INVALID_PAYTO");
  const port = u.port && u.port !== DEFAULT_PORTS[u.protocol] ? `:${u.port}` : "";
  const path = u.pathname.replace(/\/+$/, "");
  return `${u.protocol}//${u.hostname.toLowerCase()}${port}${path}#${payTo}`;
}

/**
 * Identity used for SELF_REFERENCE / CYCLE comparison (C4-P2-1 follow-up): the canonical
 * providerId with host aliases folded — loopback names/addresses (localhost, 127.0.0.0/8, ::1)
 * compare equal and a trailing dot on the hostname is ignored. Conservative: aliases can only
 * make a cycle MORE likely to be detected. Unparseable ids compare by their raw string.
 */
export function providerIdentityKey(id: string): string {
  const i = typeof id === "string" ? id.lastIndexOf("#") : -1;
  if (i <= 0) return String(id);
  let u: URL;
  try {
    u = new URL(id.slice(0, i));
  } catch {
    return id;
  }
  let host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host)) host = "loopback";
  const port = u.port && u.port !== DEFAULT_PORTS[u.protocol] ? `:${u.port}` : "";
  return `${u.protocol}//${host}${port}${u.pathname.replace(/\/+$/, "")}#${id.slice(i + 1)}`;
}

/** Deterministic JSON: sorted object keys, no whitespace. Rejects non-JSON values. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new DomainError("NON_CANONICAL", "non-finite number");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  throw new DomainError("NON_CANONICAL", `unsupported value of type ${typeof v}`);
}

function sha256Hex(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/** Independent of role: (providerId, resourceId) identifies a component. */
export function componentKey(ref: Pick<ComponentRef, "providerId" | "resourceId">): string {
  return sha256Hex(canonicalJson([ref.providerId, ref.resourceId]));
}

export function canonicalManifest(m: CompositionManifest): CompositionManifest {
  const components = [...m.components].sort((a, b) => {
    const ka = componentKey(a);
    const kb = componentKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return { ...m, components };
}

export function manifestId(m: CompositionManifest): ManifestId {
  return sha256Hex(canonicalJson(canonicalManifest(m)));
}

/** M1 binding: anything bound to a manifestId rejects a manifest whose content differs. */
export function assertManifestBinding(bound: { manifestId: ManifestId }, m: CompositionManifest): void {
  if (manifestId(m) !== bound.manifestId) {
    throw new DomainError("MANIFEST_MISMATCH", "manifest content differs from the bound manifestId");
  }
}

// ---------------------------------------------------------------------------------------------
// Validation (spec §4.1)
// ---------------------------------------------------------------------------------------------

export type ManifestErrorCode =
  | "INVALID_VERSION"
  | "INVALID_SETTLEMENT"
  | "INVALID_FIELD"
  | "COMPONENT_COUNT"
  | "DUPLICATE_COMPONENT"
  | "SELF_REFERENCE"
  | "DEPTH_EXCEEDED"
  | "LEAVES_EXCEEDED"
  | "CYCLE"
  | "INVALID_AMOUNT"
  | "PRICE_BELOW_COST"
  | "DURATION_NOT_COVERED"
  | "INVALID_DURATION"
  | "HOLD_INFEASIBLE"
  | "INVALID_PAYTO"
  | "RESALE_NOT_PERMITTED"
  | "NON_CANONICAL_PROVIDER"
  | "NESTED_UNVERIFIED"
  | "NESTED_DECLARATION_MISMATCH";

export interface ManifestError {
  code: ManifestErrorCode;
  path: string;
}

export interface ValidationContext {
  settleSafetySec: number;
  activationBudgetSec: number;
  limits?: CompositionLimits;
  /** Clock-skew margin: each component must back durationSec + skewSec (item d). Default 0. */
  skewSec?: number;
  /** Verified nested manifests by manifestId. A composite component is checked against its own manifest (item a). */
  nestedManifests?: Readonly<Record<ManifestId, CompositionManifest>>;
}

/** A providerId is canonical iff it round-trips through providerIdOf (item b). */
export function isCanonicalProviderId(id: unknown): boolean {
  if (typeof id !== "string") return false;
  const i = id.lastIndexOf("#");
  if (i <= 0 || i === id.length - 1) return false;
  try {
    return providerIdOf(id.slice(0, i), id.slice(i + 1)) === id;
  } catch {
    return false;
  }
}

function claimsComposite(d: ComponentRef["declared"]): boolean {
  return d.depth > 0 || d.compositionPath.length > 0 || (d.leaves !== undefined && d.leaves !== 1) || d.manifestId !== undefined;
}

export function declaredLeaves(ref: ComponentRef): number {
  const l = ref.declared.leaves;
  return l === undefined ? 1 : l;
}

export function validateManifest(m: CompositionManifest, ctx: ValidationContext): { ok: true } | { ok: false; errors: ManifestError[] } {
  const limits = ctx.limits ?? DEFAULT_COMPOSITION_LIMITS;
  const errors: ManifestError[] = [];
  const err = (code: ManifestErrorCode, path: string) => errors.push({ code, path });

  if ((m as { version: unknown }).version !== 1) err("INVALID_VERSION", "version");
  if ((m as { settlement: unknown }).settlement !== "back_to_back") err("INVALID_SETTLEMENT", "settlement");
  if (typeof m.providerId !== "string" || m.providerId.length === 0) err("INVALID_FIELD", "providerId");
  else if (!isCanonicalProviderId(m.providerId)) err("NON_CANONICAL_PROVIDER", "providerId");
  if (typeof m.resourceId !== "string" || m.resourceId.length === 0) err("INVALID_FIELD", "resourceId");
  if (!isPositiveSafeInt(m.durationSec)) err("INVALID_DURATION", "durationSec");

  const comps = Array.isArray(m.components) ? m.components : [];
  if (comps.length < 1 || comps.length > limits.maxComponents) err("COMPONENT_COUNT", "components");

  const seen = new Set<string>();
  let maxDepth = 0;
  let leaves = 0;
  let sum = 0n;
  let amountsOk = true;
  let minHold: number | null = null;

  comps.forEach((c, i) => {
    const p = `components[${i}]`;
    if (typeof c.providerId !== "string" || c.providerId.length === 0) err("INVALID_FIELD", `${p}.providerId`);
    else if (!isCanonicalProviderId(c.providerId)) err("NON_CANONICAL_PROVIDER", `${p}.providerId`);
    if (typeof c.resourceId !== "string" || c.resourceId.length === 0) err("INVALID_FIELD", `${p}.resourceId`);
    const k = componentKey(c);
    if (seen.has(k)) err("DUPLICATE_COMPONENT", p);
    seen.add(k);
    if (typeof c.providerId === "string" && providerIdentityKey(c.providerId) === providerIdentityKey(m.providerId))
      err("SELF_REFERENCE", `${p}.providerId`);
    const d = c.declared;
    const depthOk = !!d && Number.isSafeInteger(d.depth) && d.depth >= 0 && Array.isArray(d.compositionPath);
    const l = d ? declaredLeaves(c) : Number.NaN;
    if (!depthOk || !Number.isSafeInteger(l) || l < 1) {
      err("INVALID_FIELD", `${p}.declared`);
    } else {
      // Item (a): a composite component's declaration is only accepted if it equals the declaration
      // derived from its own verified manifest; limits are then computed from verified data.
      let eff = { depth: d.depth, compositionPath: d.compositionPath, leaves: l };
      if (claimsComposite(d)) {
        const nested = d.manifestId === undefined ? undefined : ctx.nestedManifests?.[d.manifestId];
        if (nested === undefined || manifestId(nested) !== d.manifestId) {
          err("NESTED_UNVERIFIED", `${p}.declared.manifestId`);
        } else if (nested.providerId !== c.providerId || nested.resourceId !== c.resourceId || !validateManifest(nested, ctx).ok) {
          err("NESTED_UNVERIFIED", `${p}.declared.manifestId`);
        } else {
          const v = compositeDeclaration(nested);
          if (v.depth !== d.depth || v.leaves !== l || canonicalJson(v.compositionPath) !== canonicalJson(d.compositionPath)) {
            err("NESTED_DECLARATION_MISMATCH", `${p}.declared`);
          }
          eff = {
            depth: Math.max(v.depth, d.depth),
            compositionPath: [...new Set([...v.compositionPath, ...d.compositionPath])],
            leaves: Math.max(v.leaves, l),
          };
        }
      }
      maxDepth = Math.max(maxDepth, eff.depth);
      leaves += eff.leaves;
      const self = providerIdentityKey(m.providerId);
      if (eff.compositionPath.some((x) => providerIdentityKey(x) === self)) err("CYCLE", `${p}.declared.compositionPath`);
    }
    const q = c.quote;
    if (!q || !isValidAmount(q.amount)) {
      err("INVALID_AMOUNT", `${p}.quote.amount`);
      amountsOk = false;
    } else sum += BigInt(q.amount);
    if (!q || !isPositiveSafeInt(q.durationSec)) err("INVALID_DURATION", `${p}.quote.durationSec`);
    else if (isPositiveSafeInt(m.durationSec) && q.durationSec < m.durationSec + (ctx.skewSec ?? 0))
      err("DURATION_NOT_COVERED", `${p}.quote.durationSec`);
    if (!q || !isPositiveSafeInt(q.holdSec)) err("INVALID_DURATION", `${p}.quote.holdSec`);
    else minHold = minHold === null ? q.holdSec : Math.min(minHold, q.holdSec);
    if (!q || !isAlgorandAddressSyntax(q.payTo)) err("INVALID_PAYTO", `${p}.quote.payTo`);
    if (q?.resaleAllowed !== true) err("RESALE_NOT_PERMITTED", `${p}.quote.resaleAllowed`);
  });

  if (comps.length > 0) {
    if (1 + maxDepth > limits.maxDepth) err("DEPTH_EXCEEDED", "components");
    if (leaves > limits.maxLeaves) err("LEAVES_EXCEEDED", "components");
  }
  if (!isValidAmount(m.price)) err("INVALID_AMOUNT", "price");
  else if (amountsOk && BigInt(m.price) < sum) err("PRICE_BELOW_COST", "price");
  if (minHold !== null && !(minHold > ctx.settleSafetySec + ctx.activationBudgetSec)) err("HOLD_INFEASIBLE", "components");

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

// ---------------------------------------------------------------------------------------------
// Composite as a Resource (same abstraction; recursion through declared data)
// ---------------------------------------------------------------------------------------------

export function isCompositeResource(r: Resource): r is CompositeResource {
  return (r as Partial<CompositeResource>).kind === "composite";
}

/** Declared composition data of a composite: depth, path (self + all composites below), leaves. */
export function compositeDeclaration(m: CompositionManifest): { depth: number; compositionPath: ProviderId[]; leaves: number } {
  let depth = 0;
  let leaves = 0;
  const path: ProviderId[] = [m.providerId];
  for (const c of m.components) {
    depth = Math.max(depth, c.declared.depth);
    leaves += declaredLeaves(c);
    for (const p of c.declared.compositionPath) if (!path.includes(p)) path.push(p);
  }
  return { depth: depth + 1, compositionPath: path, leaves };
}

/** Publishes a composite through the standard Resource shape. Refuses an invalid manifest. */
export function toCompositeResource(
  m: CompositionManifest,
  base: Omit<Resource, "resourceId" | "pricing"> & { resaleAllowed?: boolean },
  ctx: ValidationContext,
  disclosure?: { roles: string[] },
): CompositeResource {
  const v = validateManifest(m, ctx);
  if (!v.ok) throw new DomainError("INVALID_MANIFEST", v.errors.map((e) => e.code).join(","));
  const decl = compositeDeclaration(m);
  return {
    ...base,
    resourceId: m.resourceId,
    pricing: [{ durationSec: m.durationSec, amount: m.price }],
    kind: "composite",
    manifestId: manifestId(m),
    depth: decl.depth,
    compositionPath: decl.compositionPath,
    leaves: decl.leaves,
    ...(disclosure ? { disclosure } : {}),
  };
}

/** References any Resource (primitive or composite) as a component, through the same abstraction. */
export function componentRefFor(
  providerId: ProviderId,
  r: Resource & { resaleAllowed?: boolean },
  role: string,
  durationSec: number,
  amount: string,
): ComponentRef {
  const declared = isCompositeResource(r)
    ? { depth: r.depth, compositionPath: [...r.compositionPath], leaves: r.leaves, manifestId: r.manifestId }
    : { depth: 0, compositionPath: [] as ProviderId[] };
  const quote: ComponentQuote = { durationSec, amount, holdSec: r.holdSec, payTo: r.payTo, resaleAllowed: r.resaleAllowed === true };
  return { providerId, resourceId: r.resourceId, role, quote, declared };
}

// ---------------------------------------------------------------------------------------------
// Time nesting (N3, N4)
// ---------------------------------------------------------------------------------------------

/**
 * holdUntil = min(component holdUntil) − (settleSafety + activationBudget);
 * exclusiveUntil = min(component exclusiveUntil) − skew. Each is null if any component value is
 * missing, if there are no components, or if the bound is not after `now` (fail closed).
 */
export function compositeTimes(
  components: readonly ComponentHolding[],
  now: number,
  margins: TimeMargins,
): { holdUntil: number | null; exclusiveUntil: number | null } {
  const pick = (f: (o: ComponentObservation) => number | null): number | null => {
    if (components.length === 0) return null;
    let min = Number.POSITIVE_INFINITY;
    for (const c of components) {
      const v = c.observed ? f(c.observed) : null;
      if (v === null || !Number.isSafeInteger(v)) return null;
      min = Math.min(min, v);
    }
    return min;
  };
  const h = pick((o) => o.holdUntil);
  const e = pick((o) => o.exclusiveUntil);
  const holdUntil = h === null ? null : h - (margins.settleSafetySec + margins.activationBudgetSec);
  const exclusiveUntil = e === null ? null : e - margins.skewSec;
  return {
    holdUntil: holdUntil !== null && holdUntil > now ? holdUntil : null,
    exclusiveUntil: exclusiveUntil !== null && exclusiveUntil > now ? exclusiveUntil : null,
  };
}

/** Both levels: the composite window lies within each component's window, minus margins. */
export function isTimeNested(rental: Pick<CompositeRental, "holdUntil" | "exclusiveUntil" | "components">, margins: TimeMargins): boolean {
  if (rental.components.length === 0) return false;
  for (const c of rental.components) {
    const o = c.observed;
    if (rental.holdUntil !== null) {
      if (!o || o.holdUntil === null) return false;
      if (rental.holdUntil > o.holdUntil - (margins.settleSafetySec + margins.activationBudgetSec)) return false;
    }
    if (rental.exclusiveUntil !== null) {
      if (!o || o.exclusiveUntil === null) return false;
      if (rental.exclusiveUntil > o.exclusiveUntil - margins.skewSec) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// Backing and routing (B1, B3, O1)
// ---------------------------------------------------------------------------------------------

function freshActive(o: ComponentObservation | null, now: number, obsWindow: number): boolean {
  return (
    o !== null && o.state === "ACTIVE" && o.at <= now && now - o.at <= obsWindow && o.exclusiveUntil !== null && now < o.exclusiveUntil
  );
}

/** B1: every component reserved, paid (confirmed) and observed ACTIVE, fresh and unexpired. */
export function isBacked(rental: Pick<CompositeRental, "components" | "customerPaymentTxId">, now: number, obsWindow: number): boolean {
  if (rental.customerPaymentTxId === null || rental.components.length === 0) return false;
  return rental.components.every((c) => c.rentalId !== null && c.paymentStatus === "confirmed" && freshActive(c.observed, now, obsWindow));
}

/** B3/O1: composite access is valid only while ACTIVE, unexpired, and fully backed right now. */
export function isCompositeAccessValid(
  rental: CompositeRental,
  now: number,
  obsWindow: number,
): { ok: true } | { ok: false; reason: string } {
  if (rental.state !== "ACTIVE") return { ok: false, reason: "not_active" };
  if (rental.exclusiveUntil === null || !(now < rental.exclusiveUntil)) return { ok: false, reason: "expired" };
  if (!isBacked(rental, now, obsWindow)) return { ok: false, reason: "not_backed" };
  return { ok: true };
}

export type RouteDecision = "allow" | "COMPONENT_UNVERIFIED" | "COMPONENT_NOT_ACTIVE" | "RENTAL_NOT_ACTIVE";

export function routeDecision(rental: CompositeRental, key: string, now: number, obsWindow: number): RouteDecision {
  if (rental.state !== "ACTIVE" || rental.exclusiveUntil === null || !(now < rental.exclusiveUntil)) return "RENTAL_NOT_ACTIVE";
  const c = rental.components.find((x) => x.key === key);
  if (!c) return "COMPONENT_UNVERIFIED";
  const o = c.observed;
  if (o === null || o.state === "UNOBSERVABLE" || o.at > now || now - o.at > obsWindow) return "COMPONENT_UNVERIFIED";
  if (o.state !== "ACTIVE" || o.exclusiveUntil === null || !(now < o.exclusiveUntil)) return "COMPONENT_NOT_ACTIVE";
  if (c.rentalId === null || c.paymentStatus !== "confirmed") return "COMPONENT_UNVERIFIED";
  return "allow";
}

// ---------------------------------------------------------------------------------------------
// Obligations (K1, K2, M8)
// ---------------------------------------------------------------------------------------------

export function releaseObligation(key: string): Obligation {
  return { id: `release_component:${key}`, kind: "release_component", target: key, state: "open", evidence: null };
}

export function refundObligation(rental: Pick<CompositeRental, "rentalId" | "customerPaymentTxId" | "price">): Obligation {
  return {
    id: `refund_customer:${rental.rentalId}`,
    kind: "refund_customer",
    target: rental.customerPaymentTxId ?? `rental:${rental.rentalId}`,
    amount: parseAmount(rental.price).toString(),
    state: "open",
    evidence: null,
  };
}

/** Idempotent merge by id: never duplicates and never resets an existing obligation's progress. */
export function mergeObligations(existing: readonly Obligation[], added: readonly Obligation[]): Obligation[] {
  const out = [...existing];
  for (const o of added) if (!out.some((e) => e.id === o.id)) out.push(o);
  return out;
}

/** Moves an obligation forward. "done" requires evidence; progress never goes backwards. */
export function advanceObligation(
  list: readonly Obligation[],
  id: string,
  state: "pending" | "done",
  evidence: string | null,
): Obligation[] {
  const rank = { open: 0, pending: 1, done: 2 } as const;
  if (!list.some((o) => o.id === id)) throw new DomainError("UNKNOWN_OBLIGATION");
  return list.map((o) => {
    if (o.id !== id) return o;
    if (rank[state] < rank[o.state]) throw new DomainError("OBLIGATION_REGRESSION");
    if (state === "done" && (evidence === null || evidence.length === 0)) throw new DomainError("OBLIGATION_EVIDENCE_REQUIRED");
    return { ...o, state, evidence: evidence ?? o.evidence };
  });
}

export function openObligations(list: readonly Obligation[]): Obligation[] {
  return list.filter((o) => o.state !== "done");
}

const PAID_STATES: readonly CompositeState[] = ["ACQUIRING", "ACTIVE", "DEGRADED", "REFUND_DUE", "REFUND_PENDING", "RECOVERY_REQUIRED"];

/** Refusal at reserve: release every component except the refusers (fail closed: unknown outcomes too). Never a refund (B2). */
export function obligationsOnRefusal(rental: Pick<CompositeRental, "components">, refusedKeys: readonly string[]): Obligation[] {
  return rental.components.filter((c) => !refusedKeys.includes(c.key)).map((c) => releaseObligation(c.key));
}

/** K2: composite release or expiry releases every component. */
export function obligationsOnRelease(rental: Pick<CompositeRental, "components">): Obligation[] {
  return rental.components.map((c) => releaseObligation(c.key));
}

/** After customer payment: full refund + release of the remaining components; before: releases only. */
export function obligationsOnComponentFailure(rental: CompositeRental, failedKey: string): Obligation[] {
  const releases = rental.components.filter((c) => c.key !== failedKey).map((c) => releaseObligation(c.key));
  return PAID_STATES.includes(rental.state) ? [refundObligation(rental), ...releases] : releases;
}

/** F6/M8: full price while owed; "0" once REFUNDED or when nothing is owed. */
export function refundLiability(rental: Pick<CompositeRental, "state" | "price">): string {
  return rental.state === "REFUND_DUE" || rental.state === "REFUND_PENDING" || rental.state === "RECOVERY_REQUIRED"
    ? parseAmount(rental.price).toString()
    : "0";
}

/**
 * C3-F2: customer refund status, driven ONLY by refund evidence: "refunded" requires the
 * refund_customer obligation closed with the confirmed refund txId (REFUNDED state).
 */
export type CustomerRefundStatus = "none" | "owed" | "submitted" | "refunded";
export function customerRefundStatus(rental: Pick<CompositeRental, "state" | "obligations" | "refundTxId">): CustomerRefundStatus {
  const ob = rental.obligations.find((o) => o.kind === "refund_customer");
  if (rental.state === "REFUNDED" && ob?.state === "done" && ob.evidence && ob.evidence === rental.refundTxId) return "refunded";
  if (rental.state === "REFUND_PENDING" && rental.refundTxId) return "submitted";
  if (rental.state === "REFUND_DUE" || rental.state === "RECOVERY_REQUIRED" || rental.state === "REFUND_PENDING") return "owed";
  return "none";
}

/** C3-F2: per-component release status, independent of the customer refund. */
export function componentReleaseStatus(
  rental: Pick<CompositeRental, "obligations" | "components">,
): { key: string; state: "none" | Obligation["state"]; evidence: string | null }[] {
  return rental.components.map((c) => {
    const o = rental.obligations.find((x) => x.kind === "release_component" && x.target === c.key);
    return { key: c.key, state: o ? o.state : "none", evidence: o?.evidence ?? null };
  });
}

// ---------------------------------------------------------------------------------------------
// State machine (spec §6.4)
// ---------------------------------------------------------------------------------------------

export type CompositeEvent =
  | { type: "HOLD_LAPSED" }
  | { type: "CUSTOMER_PAYMENT_VERIFIED"; txId: string; preflightPassed: boolean; holdsValid: boolean }
  | { type: "SETTLE_FAILED" }
  | { type: "SETTLE_UNKNOWN" }
  | { type: "CUSTOMER_PAYMENT_CONFIRMED"; holdsValid: boolean }
  | { type: "CUSTOMER_PAYMENT_ABSENT" }
  | { type: "BACKING_OBSERVED"; obsWindow: number; margins: TimeMargins; durationSec: number }
  | { type: "COMPONENT_FAILED"; key: string }
  | { type: "COMPONENT_NOT_ACTIVE"; key: string }
  | { type: "REFUND_OWED" }
  | { type: "RELEASED" }
  | { type: "EXPIRED" }
  | { type: "REFUND_SUBMITTED"; txId: string }
  | { type: "REFUND_CONFIRMED"; txId: string }
  | { type: "REFUND_ABSENT"; ownerApproved: boolean; cannotSettleEvidence: string }
  /** ACQUIRING deadline passed. `unresolved`: some component payment outcome is still unknown. */
  | { type: "ACQUISITION_DEADLINE"; unresolved: boolean }
  /** Legacy RECOVERY_REQUIRED → REFUND_DUE (C3-F2: the refund no longer waits for release evidence). */
  | { type: "RECOVERY_RESOLVED" };

export const COMPOSITE_EVENT_TYPES: readonly CompositeEvent["type"][] = [
  "HOLD_LAPSED",
  "CUSTOMER_PAYMENT_VERIFIED",
  "SETTLE_FAILED",
  "SETTLE_UNKNOWN",
  "CUSTOMER_PAYMENT_CONFIRMED",
  "CUSTOMER_PAYMENT_ABSENT",
  "BACKING_OBSERVED",
  "COMPONENT_FAILED",
  "COMPONENT_NOT_ACTIVE",
  "REFUND_OWED",
  "RELEASED",
  "EXPIRED",
  "REFUND_SUBMITTED",
  "REFUND_CONFIRMED",
  "REFUND_ABSENT",
  "ACQUISITION_DEADLINE",
  "RECOVERY_RESOLVED",
];

/** [*] → HELD (every hold verified and a feasible nested hold) or REFUSED (release obligations recorded). */
export function openComposite(
  base: Pick<CompositeRental, "rentalId" | "manifestId" | "price" | "components">,
  outcome: { refusedKeys: readonly string[] },
  now: number,
  margins: TimeMargins,
): CompositeRental {
  parseAmount(base.price);
  const r: CompositeRental = {
    ...base,
    state: "HELD",
    holdUntil: null,
    exclusiveUntil: null,
    obligations: [],
    customerPaymentTxId: null,
    refundTxId: null,
  };
  if (outcome.refusedKeys.length > 0) return { ...r, state: "REFUSED", obligations: obligationsOnRefusal(r, outcome.refusedKeys) };
  const allHeld = r.components.length > 0 && r.components.every((c) => c.rentalId !== null && c.observed?.state === "HELD");
  const { holdUntil } = compositeTimes(r.components, now, margins);
  if (!allHeld || holdUntil === null) return { ...r, state: "REFUSED", obligations: obligationsOnRefusal(r, []) };
  return { ...r, holdUntil };
}

function invalid(r: CompositeRental, e: CompositeEvent): never {
  throw new DomainError("INVALID_TRANSITION", `${e.type} not allowed in ${r.state}`);
}

/** Total state machine: every pair not in §6.4 throws INVALID_TRANSITION. Terminal states absorb. */
export function transition(rental: CompositeRental, event: CompositeEvent, now: number): CompositeRental {
  const r = rental;
  const to = (state: CompositeState, patch: Partial<CompositeRental> = {}, add: Obligation[] = []): CompositeRental => ({
    ...r,
    ...patch,
    state,
    obligations: mergeObligations(r.obligations, add),
  });
  const refundAndRelease = () => [refundObligation(r), ...obligationsOnRelease(r)];
  switch (r.state) {
    case "HELD":
      if (event.type === "HOLD_LAPSED") return to("EXPIRED", {}, obligationsOnRelease(r));
      if (event.type === "CUSTOMER_PAYMENT_VERIFIED") {
        if (!event.preflightPassed) throw new DomainError("PREFLIGHT_FAILED");
        if (!event.holdsValid || r.holdUntil === null || !(now < r.holdUntil)) throw new DomainError("HOLDS_NOT_VALID");
        if (!event.txId) throw new DomainError("INVALID_TXID");
        return to("SETTLING", { customerPaymentTxId: event.txId });
      }
      return invalid(r, event);
    case "SETTLING":
      if (event.type === "SETTLE_FAILED") return to("HELD", { customerPaymentTxId: null });
      if (event.type === "SETTLE_UNKNOWN") return to("UNKNOWN");
      // Interpretation (fail closed): confirmed with holds lost is owed a refund, never acquired.
      if (event.type === "CUSTOMER_PAYMENT_CONFIRMED") return event.holdsValid ? to("ACQUIRING") : to("REFUND_DUE", {}, refundAndRelease());
      return invalid(r, event);
    case "UNKNOWN":
      if (event.type === "CUSTOMER_PAYMENT_CONFIRMED") return event.holdsValid ? to("ACQUIRING") : to("REFUND_DUE", {}, refundAndRelease());
      if (event.type === "CUSTOMER_PAYMENT_ABSENT")
        return to("EXPIRED", { customerPaymentTxId: r.customerPaymentTxId }, obligationsOnRelease(r));
      return invalid(r, event);
    case "ACQUIRING":
      if (event.type === "BACKING_OBSERVED") {
        if (!isBacked(r, now, event.obsWindow)) throw new DomainError("NOT_BACKED", "every component must be observed ACTIVE and paid");
        const { exclusiveUntil } = compositeTimes(r.components, now, event.margins);
        if (exclusiveUntil === null) throw new DomainError("NOT_BACKED", "no nested exclusive window");
        // Item (d): the quoted customer duration must fit within the verified backing (minus margins).
        if (!isPositiveSafeInt(event.durationSec)) throw new DomainError("INVALID_DURATION");
        if (now + event.durationSec > exclusiveUntil) throw new DomainError("DURATION_NOT_BACKED", "backing shorter than quoted duration");
        return to("ACTIVE", { exclusiveUntil: now + event.durationSec });
      }
      if (event.type === "COMPONENT_FAILED") return to("REFUND_DUE", {}, obligationsOnComponentFailure(r, event.key));
      // C3-P2-2 / C3-F2: the deadline never activates and never erases obligations. The customer
      // refund and each component release are independent obligations: the refund is owed now
      // (REFUND_DUE), while unknown component outcomes stay unresolved in their own release
      // obligation until provider evidence closes it (`unresolved` is journal detail only).
      if (event.type === "ACQUISITION_DEADLINE") return to("REFUND_DUE", {}, refundAndRelease());
      return invalid(r, event);
    case "RECOVERY_REQUIRED":
      // C3-F2 (legacy records): the refund no longer waits for component release evidence.
      // Open release obligations are kept as they are (never dropped, never closed here).
      if (event.type === "RECOVERY_RESOLVED") return to("REFUND_DUE", {}, [refundObligation(r)]);
      return invalid(r, event);
    case "ACTIVE":
      if (event.type === "COMPONENT_NOT_ACTIVE") {
        if (!r.components.some((c) => c.key === event.key)) throw new DomainError("UNKNOWN_COMPONENT");
        return to("DEGRADED");
      }
      if (event.type === "RELEASED" || event.type === "EXPIRED") return to("ENDED", {}, obligationsOnRelease(r));
      return invalid(r, event);
    case "DEGRADED":
      if (event.type === "REFUND_OWED") return to("REFUND_DUE", {}, refundAndRelease());
      if (event.type === "RELEASED" || event.type === "EXPIRED") return to("ENDED", {}, obligationsOnRelease(r));
      return invalid(r, event);
    case "REFUND_DUE":
      if (event.type === "REFUND_SUBMITTED") {
        if (!event.txId) throw new DomainError("INVALID_TXID");
        return to("REFUND_PENDING", { refundTxId: event.txId }, [refundObligation(r)]);
      }
      return invalid(r, event);
    case "REFUND_PENDING":
      if (event.type === "REFUND_CONFIRMED") {
        if (!event.txId || event.txId !== r.refundTxId) throw new DomainError("REFUND_TXID_MISMATCH");
        const ob = refundObligation(r);
        return {
          ...r,
          state: "REFUNDED",
          obligations: advanceObligation(mergeObligations(r.obligations, [ob]), ob.id, "done", event.txId),
        };
      }
      if (event.type === "REFUND_ABSENT") {
        // Owner-approved: a replacement refund needs evidence the previous one can never settle.
        // Returning to REFUND_DUE records the old txid; it authorizes no payment or signature by itself.
        if (!event.ownerApproved) throw new DomainError("OWNER_APPROVAL_REQUIRED");
        if (!event.cannotSettleEvidence) throw new DomainError("CANNOT_SETTLE_EVIDENCE_REQUIRED");
        const superseded = [...(r.supersededRefundTxIds ?? []), { txId: r.refundTxId ?? "", evidence: event.cannotSettleEvidence }];
        return to("REFUND_DUE", { refundTxId: null, supersededRefundTxIds: superseded });
      }
      return invalid(r, event);
    default:
      return invalid(r, event);
  }
}

// ---------------------------------------------------------------------------------------------
// Customer projection (spec §2): a composite rental looks like a standard Rental.
// ---------------------------------------------------------------------------------------------

export type CustomerProjection = { state: RentalState } | { error: "COMPONENT_UNAVAILABLE" | "REFUND_OWED" | "REFUNDED" };

export function projectState(s: CompositeState): CustomerProjection {
  switch (s) {
    case "ACQUIRING":
      return { state: "SETTLING" };
    case "DEGRADED":
      return { state: "ACTIVE" }; // access refused by O1 (isCompositeAccessValid / routeDecision)
    case "REFUSED":
      return { error: "COMPONENT_UNAVAILABLE" };
    case "REFUND_DUE":
    case "REFUND_PENDING":
    case "RECOVERY_REQUIRED":
      return { error: "REFUND_OWED" };
    case "REFUNDED":
      return { error: "REFUNDED" };
    default:
      return { state: s };
  }
}

/** Standard Rental view where one exists (null for error-mapped states). */
export function toRentalView(
  r: CompositeRental,
  resourceId: string,
  meta: Pick<Rental, "agentRef" | "payer" | "durationSec" | "createdAt" | "activatedAt" | "endedAt" | "endReason">,
): Rental | null {
  const p = projectState(r.state);
  if (!("state" in p)) return null;
  return {
    rentalId: r.rentalId,
    resourceId,
    amount: r.price,
    state: p.state,
    holdUntil: r.holdUntil ?? 0,
    exclusiveUntil: r.exclusiveUntil,
    ...meta,
  };
}
