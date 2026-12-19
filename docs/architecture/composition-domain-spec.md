# Task 007.1 — Chain-Independent Composition Domain: Implementation Specification

Status: **DESIGN_READY**; implementation starts after Gate B1. Parent: [`mvp-architecture-spec.md`](../product/mvp-architecture-spec.md) §5–§8.

**Scope:** pure TypeScript in `packages/rental-domain`.
- No I/O, no HTTP, no x402, no chain, no wallets, no network.
- No event vocabulary.

Deliverable: a separate Draft PR. **Gate C1** is reached when the domain invariant tests pass.

## 1. Reuse, do not duplicate
Extended rather than copied (`packages/rental-domain/src/index.ts` [V]):
- `Resource`, `Rental`, `RentalState`, `PriceTier`;
- `computeExpiry`, `priceFor`, `isOccupying`, `isAccessValid`, `DomainError`.

The composite types **embed** these; there is no inheritance hierarchy. New code goes in `src/composition.ts`, re-exported from `index.ts`, so primitive code paths are unchanged.

## 2. Types
```ts
/** Stable provider identity: never a role name. */
type ProviderId = string;          // canonical: normalizedBaseUrl + "#" + payTo  (see §4.1)
interface ComponentRef {
  providerId: ProviderId;
  resourceId: string;              // the same resourceId under two providers = two components
  role: string;                    // free configuration label ("venue", "ads", …); never interpreted
  quote: { durationSec: number; amount: string /* base units */; holdSec: number; payTo: string };
  /** Declared by the component's provider if it is composite (else depth 0, path []). */
  declared: { depth: number; compositionPath: ProviderId[] };
}
interface CompositionManifest {
  version: 1;
  providerId: ProviderId;          // the Composite Provider publishing it
  resourceId: string;              // the composite resource id
  components: ComponentRef[];      // 1..MAX_COMPONENTS, sorted canonically by (providerId, resourceId)
  price: string;                   // base units
  durationSec: number;
  settlement: "back_to_back";      // strategy id (layer C); only value accepted in the MVP
}
type ManifestId = string;          // sha256(canonicalJson(manifest)), hex
interface CompositeResource extends Resource {
  kind: "composite"; manifestId: ManifestId; depth: number; compositionPath: ProviderId[];
  disclosure?: { roles: string[] };
}
type CompositeState =
  | "HELD" | "REFUSED" | "EXPIRED" | "SETTLING" | "UNKNOWN" | "ACQUIRING"
  | "ACTIVE" | "DEGRADED" | "ENDED" | "REFUND_DUE" | "REFUND_PENDING" | "REFUNDED";
interface ComponentHolding {
  key: string;                     // componentKey(ref)
  requestId: string;               // stable per (compositeRentalId, key): K3
  rentalId: string | null;         // the component's rental id once reserved
  observed: { state: RentalState | "UNOBSERVABLE"; holdUntil: number | null;
              exclusiveUntil: number | null; at: number } | null;
  paymentRef: string | null;       // paymentId in the payment core (layer D)
}
interface Obligation {             // K1: compensation and refunds are persisted obligations
  id: string; kind: "release_component" | "refund_customer";
  target: string;                  // component key, or the customer payment ref
  amount?: string; state: "open" | "pending" | "done"; evidence: string | null;
}
interface CompositeRental {
  rentalId: string; manifestId: ManifestId; state: CompositeState;
  holdUntil: number | null; exclusiveUntil: number | null;
  components: ComponentHolding[]; obligations: Obligation[];
  customerPaymentTxId: string | null; refundTxId: string | null;
}
```
Visible to the customer: a `CompositeRental` projects to a standard `Rental` view. `ACQUIRING` maps to `SETTLING`; `DEGRADED` maps to `ACTIVE` with access refused by O1. `REFUND_*` and `REFUSED` map to the existing error responses (M3).

## 3. Limits (bounded MVP, M15)
`MAX_DEPTH = 2`, `MAX_COMPONENTS = 8`, `MAX_LEAVES = 16`, amounts ≤ 2^64−1 base units, `durationSec` and `holdSec` positive safe integers.

## 4. Pure functions
| Function | Contract | Invariants |
|---|---|---|
| `providerIdOf(baseUrl, payTo)` | Normalizes the URL (scheme and host lower-case, default port removed, no trailing slash, no query or fragment) and joins it with the `payTo` address | P1, M22 |
| `componentKey(ref)` | `sha256(canonicalJson([providerId, resourceId]))`; independent of `role` | M22, AC2 |
| `canonicalManifest(m)` / `manifestId(m)` | Components sorted by key; canonical JSON; the id changes iff the content changes | M1 |
| `validateManifest(m, ctx)` → `{ok} \| {errors[]}` | Every check below; collects **all** errors | M1, M2, R1, R2, R3 |
| `compositeTimes(components, now, margins)` | `holdUntil = min(component holdUntil) − (settleSafety + activationBudget)`; `exclusiveUntil = min(component exclusiveUntil) − skew`; `null` if any input is missing | N3, N4 |
| `transition(rental, event, now)` | Total state machine of spec §6.4; an undefined pair throws `DomainError("INVALID_TRANSITION")` | B1, B3, F6 |
| `isBacked(rental, now, obsWindow)` | Every component observed `ACTIVE`, observation fresh, every payment confirmed | B1, O1 |
| `routeDecision(rental, componentKey, now, obsWindow)` | `allow` / `COMPONENT_UNVERIFIED` / `COMPONENT_NOT_ACTIVE` / `RENTAL_NOT_ACTIVE` | O1 |
| `obligationsOnRefusal / onRelease / onComponentFailure` | Returns the obligations to persist **before** acting | K1, K2, M8 |
| `refundLiability(rental)` | Full price when owed (M8), as a BigInt string; 0 once `REFUNDED` | F6 |

### 4.1 `validateManifest` checks
1. `version`, `settlement === "back_to_back"`.
2. 1 ≤ `components.length` ≤ `MAX_COMPONENTS`.
3. Component keys are unique, so a duplicate `(providerId, resourceId)` is refused even under different roles.
4. **R1:** no component has `providerId === manifest.providerId`.
5. **R2:**
   - `1 + max(declared.depth) ≤ MAX_DEPTH`;
   - Σ leaves ≤ `MAX_LEAVES`, where a leaf counts 1 and a composite counts its declared leaves (a declared field; 1 if absent).
6. **R3:** no component's `declared.compositionPath` contains `manifest.providerId`.
7. **M2:** `BigInt(price) ≥ Σ BigInt(quote.amount)`. All amounts must match `^(0|[1-9][0-9]*)$` and fit in u64; no `Number` arithmetic is used.
8. Durations: each `quote.durationSec ≥ durationSec`. Hold feasibility: `min(quote.holdSec) > settleSafety + activationBudget` (otherwise N3 is impossible).
9. Every `payTo` is a syntactically valid Algorand address. The check is syntax-only, using the existing validator if one is present in the domain; otherwise a structural check.

### 4.2 Cross-provider honesty statement (encoded in the docs and tests)
`declared` comes from component providers and cannot be verified. The tests assert that cycle and depth rejection works on declared data, and **document**, through a named test, that a lying declaration is *not* caught by the domain (spec §6.3).

## 5. Tests (Gate C1)
Unit tests plus property tests with `node:test` and a small seeded generator. Adding a property-testing dependency needs approval, so none is added.

| Group | Cases |
|---|---|
| Manifest validity | valid three-component manifest; each check in §4.1 fails alone with its own error; all errors collected |
| Identity | the same `resourceId` under two providers gives two keys; the same pair under two roles is a duplicate; URL normalization variants give the same `providerId`; different `payTo` gives a different id |
| Immutability | `manifestId` is stable under component reordering; it changes with any field change (property test over random single-field mutations) |
| Self-reference and cycles | self as component; a path containing self; depth 1 + 2 = 3 > max; leaves > 16; a lying declaration passes (documented limitation) |
| Hold and time nesting | property: for random component times, `compositeTimes` never exceeds any component bound; a missing component time gives `null` |
| State machine | every defined transition; random event sequences never reach `ACTIVE` without `isBacked`; `REFUNDED` only through a confirmed-refund event; terminal states absorb |
| Price coverage and precision | Σ at u64 boundaries; 2^53+1 amounts; price = Σ (allowed) and Σ+1 (refused) |
| Component failure | `onComponentFailure` after payment gives a full refund obligation plus release obligations for the remaining components; before payment, release obligations only (no refund) |
| Obligations | release and refund obligations are created before the action; idempotent re-creation produces no duplicates |
| Routing (O1) | a stale observation is refused; `UNOBSERVABLE` gives `COMPONENT_UNVERIFIED`; a non-active component gives `COMPONENT_NOT_ACTIVE` |

## 6. Out of scope for 007.1
HTTP, persistence, the provider client, payments, the exposure ledger (008.1), the gateway implementation (007.3) and live chain access.

## 7. Estimate
About 1 working day after Gate B1.

## 8. Implementation notes and interpretation decisions (Task 007.1)
Implemented in `packages/rental-domain/src/composition.ts`; tests in `packages/rental-domain/test/composition.test.ts`. Where the spec was silent or ambiguous, the fail-closed reading was chosen:
1. **`ComponentHolding.paymentStatus`** (added): B1 needs "every component payment confirmed", which `paymentRef` alone cannot express. Only `"confirmed"` counts as backing.
2. **`CompositeRental.price`** (added): bound from the manifest at reservation so that `refundLiability(rental)` and the refund obligation can carry the full price (M8/F6) without a second argument.
3. **`declared.leaves`** (optional field): a composite declares its leaf count; absent means 1 (§4.1 check 5).
4. **`compositionPath`** of a published composite = its own provider id followed by every composite provider id declared below it (deduplicated). This is what lets R3 detect a cycle at the next level up.
5. **`SETTLING → CUSTOMER_PAYMENT_CONFIRMED` with holds lost** (not drawn in §6.4) → `REFUND_DUE` with refund and release obligations, never `ACQUIRING`.
6. **`[*]`** is `openComposite`: `HELD` only if every component has a reservation observed `HELD` and the nested hold (N3) is still in the future; otherwise `REFUSED` with release obligations. A component whose reservation outcome is unknown is still released (fail closed).
7. **Backing** (`isBacked`) additionally requires a confirmed customer payment, a component `rentalId`, an observation not from the future, and an unexpired component `exclusiveUntil`. `UNKNOWN`/`SETTLING`/`UNOBSERVABLE`/`HELD` observations never count as activation.
8. **Access** (`isCompositeAccessValid`) re-checks backing at access time: a stale or missing observation refuses access even in `ACTIVE`.
9. **Obligations** are added by `transition` itself (idempotent merge by deterministic id) so they exist before any action; `advanceObligation` never regresses and requires evidence for `done`.
10. **`REFUND_PENDING → REFUND_DUE`** requires `ownerApproved: true` and non-empty `cannotSettleEvidence` (superseded by item 18); `REFUND_CONFIRMED` must carry the submitted refund txid.
11. **`compositeTimes`** returns `null` for a bound that is not after `now` as well as for a missing input. `isTimeNested` checks both N3 and N4 per direct component; transitive nesting across two levels is covered by a test.
12. **Payee syntax:** no Algorand address validator existed in the domain, so a structural check is used (58 chars, base32 `A–Z2–7`, no checksum).
13. Limits are exported as defaults (`DEFAULT_COMPOSITION_LIMITS`) and are overridable through `ValidationContext.limits` (M15: configuration, not protocol).

### 8.1 Owner-approved decisions (Gate C1 review, 2026-12-19)
14. **Owner-approved:** each component records its own payment state (`ComponentHolding.paymentStatus`).
15. **Owner-approved:** refund obligations persist until verified resolution (only a confirmed refund txid closes them).
16. **Owner-approved:** returning a blocked refund to `REFUND_DUE` does **not** authorize a new payment or signature; it only records the old txid in `supersededRefundTxIds`.
17. **Owner-approved:** reconciliation of an existing refund preserves the original txid (`REFUND_CONFIRMED` must match `refundTxId`).
18. **Owner-approved:** a replacement refund requires evidence that the previous one cannot settle (`REFUND_ABSENT.cannotSettleEvidence`, plus owner approval).
19. **Owner-approved:** address *format* validation is sufficient in the domain layer; checksum validation belongs to the Algorand adapter.

### 8.2 Consistency fixes (Gate C1 review)
20. **(a) Nested declarations are verified.** A component that claims to be a composite (depth > 0, non-empty path, leaves ≠ 1, or a `declared.manifestId`) must reference a manifest in `ValidationContext.nestedManifests` whose id, `providerId` and `resourceId` match and which itself validates. Its declaration must equal `compositeDeclaration(nested)` (`NESTED_DECLARATION_MISMATCH`), otherwise `NESTED_UNVERIFIED`. Depth, leaf and cycle limits are computed from the verified values. A component that declares itself a plain leaf is still taken at its word (§4.2 limitation, unchanged).
21. **(b) Canonical identity.** Every `providerId` in a manifest must round-trip through `providerIdOf` (`NON_CANONICAL_PROVIDER`); deduplication, ordering and binding all use `componentKey`.
22. **(c) Resale permission.** `ComponentQuote.resaleAllowed` must be `true` (default false; `RESALE_NOT_PERMITTED`). Holding an ordinary rental never grants it; `componentRefFor` copies it only from the resource.
23. **(d) Duration backing.** Manifest: each component quote must cover `durationSec + skewSec` (`ValidationContext.skewSec`). Runtime: `BACKING_OBSERVED` carries the quoted `durationSec`; activation is refused (`DURATION_NOT_BACKED`) unless `now + durationSec` ≤ the nested exclusive window, and the composite `exclusiveUntil` is set to `now + durationSec`.
24. **(e) Obligation preservation** is checked by a property test over random transitions from every state: no open/pending obligation disappears or regresses, and `done` always carries evidence.
