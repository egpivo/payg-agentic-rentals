# Rental Domain Model

Status: **final proposal** (Task 003). This is the source of truth for entities, states and invariants. It supersedes the state naming in `rental-payment-lifecycle.md` (Task 001), whose semantics are unchanged.

## 1. Mapping from the original PAYG
| Original (Solidity, `egpivo/payg-service-contracts@089cdd2`) | New domain | Change |
|---|---|---|
| `PayAsYouGoBase.Service{price, provider, usageCount}` | `Resource.pricing`, `Resource.payTo`, `usageCount` | Price per duration option; payee is an Algorand address |
| `RentalBase.Rental{exclusive, available}` | `Resource.exclusive`, `Resource.available` | same semantics |
| `currentRenter[id]`, `exclusiveUntil[id]` | derived from the single **occupying** `Rental` row of a resource | stored on the rental, not the resource; one row at a time (invariant I1) |
| `_rentalAvailable` lazy expiry | `isOccupied(resource, now)` checks state + `exclusiveUntil > now` / `holdUntil > now` | same lazy semantics; a sweeper is only cosmetic |
| `AccessLib.computeExpiry(cur, now, d)` | `computeExpiry` (TS) | ported exactly, **except** `duration = 0` (permanent) is not allowed for exclusive resources |
| `AccessLib.isValid` | `hasAccess(rental, now)` = `state=ACTIVE ∧ now < exclusiveUntil` | `isValid` uses `now <= expiry`; we use **strict `<`** so release and expiry boundaries never overlap with the next renter |
| `SplitLib.calculateSplits` | `splits()` (TS), unused in the MVP | kept for bundles/pools later |
| `earnings` + `withdraw` | not needed | x402 pays `payTo` directly |
| `SpaceSubscription` deposits | out of scope | needs escrow |

## 2. Original bugs not carried forward
1. **Renewal overwrote paid time.** `SpacePayPerUse.useSpace` / `EquipmentPayPerUse.useEquipment` set `exclusiveUntil = now + duration` even when the same renter was still active. New: renewal is a separate operation using `computeExpiry` (extend from the current expiry). Invariant I5.
2. **Implicit re-rent by the current renter** (the `renter != msg.sender` exemption in `_rentalAvailable`). New: the current renter cannot `reserve` again; they must `renew`.
3. **`defaultUsageDuration = 0` → `now + 1`.** New: `durationSec` must come from the resource's listed options (> 0).
4. **Bundles didn't lock exclusive members** (`RentalBundle.purchaseBundle`). Future bundles must reserve all exclusive members in one DB transaction.
5. **Push refunds inside payment paths** (`useService`, `rentSpace`). N/A: x402 amounts are exact; refunds are a separate, recorded operation.

## 3. Entities
```ts
Resource {
  resourceId: string            // "dev-scope-01"
  type: string                  // "test-equipment" (resource-agnostic)
  title: string
  exclusive: boolean            // MVP device: true
  available: boolean            // provider switch (maintenance)
  pricing: { durationSec: number; amount: string }[]   // amount in USDC base units (6 dp)
  asset: { network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe"; asaId: "10458941"; decimals: 6 }
  payTo: string                 // provider Algorand address (opted in to USDC)
  holdSec: number               // e.g. 90
  refundPolicy: "none"          // disclosed to agents; early release gives no refund in the MVP
  operations: string[]          // e.g. ["measure","self_test"]
}

Rental {                        // one record from reservation to end; "reservation" = state HELD
  rentalId: string              // "rnt_<uuid>"
  resourceId: string
  agentRef: string              // runtime label from the X-Agent-Ref header (audit only, not auth)
  payer: string                 // Algorand address declared at reserve; payment sender must equal it
  durationSec: number
  amount: string                // bound quote for activation
  state: RentalState
  holdUntil: number             // unix s
  activatedAt?: number
  exclusiveUntil?: number
  endedAt?: number; endReason?: "expired" | "released" | "hold_expired"
  idempotencyKey: string        // UNIQUE per (agentRef, key)
  createdAt: number
}

PaymentEvent {                  // one per settled payment (activation or renewal)
  paymentId: string
  rentalId: string
  kind: "activation" | "renewal"
  renewalId?: string
  txId: string                  // UNIQUE
  payer: string; payTo: string; asaId: string; amount: string
  network: string
  confirmedRound?: number
  status: "settling" | "confirmed" | "unknown" | "failed" | "refund_due" | "refunded"
  refundTxId?: string
  createdAt: number
}

Renewal {
  renewalId: string; rentalId: string
  durationSec: number; amount: string        // bound quote
  quoteUntil: number                          // e.g. now + 60 s
  state: "QUOTED" | "SETTLING" | "UNKNOWN" | "APPLIED" | "EXPIRED" | "REFUND_DUE"
  paymentTxId?: string          // set once at pre-settlement validation; UNIQUE; never replaced
                                // except cleared when the txid is definitively absent (failed)
  previousUntil?: number; newUntil?: number
  idempotencyKey: string
}

RenterKey {                     // opaque; issued at reservation; only its SHA-256 is stored
  keyHash: string
  rentalId: string
  // authorizes GET/activate/renew/release for this rental only; read-only once the rental ends
}

AccessToken {                   // opaque bearer; device operations only; only its SHA-256 is stored
  tokenHash: string
  rentalId: string
  issuedAt: number
  revokedAt?: number            // set on release/end
  // validity is never stored: it is derived live from the rental (ACTIVE ∧ now < exclusiveUntil)
}
```

## 4. State machines

### Rental
```mermaid
stateDiagram-v2
  [*] --> HELD: reserve (resource free)
  HELD --> SETTLING: activate, verify ok
  HELD --> EXPIRED: now ≥ holdUntil
  SETTLING --> ACTIVE: settled ∧ settledAt < holdUntil
  SETTLING --> HELD: settle failed, txid definitively absent
  SETTLING --> UNKNOWN: confirmation timeout
  SETTLING --> EXPIRED: settled after hold lost → PaymentEvent.refund_due
  UNKNOWN --> ACTIVE: reconcile: confirmed in time
  UNKNOWN --> EXPIRED: reconcile: absent after lastValid, or confirmed late (refund_due)
  ACTIVE --> ACTIVE: renewal applied (exclusiveUntil extended)
  ACTIVE --> ENDED: release (endReason=released)
  ACTIVE --> ENDED: now ≥ exclusiveUntil ∧ no renewal SETTLING/UNKNOWN (endReason=expired, lazy)
```
`UNKNOWN` is the SETTLING family with outcome unknown (Phase 0 requirement 3): it is entered only from SETTLING and left only by reconciliation by txid.

**Occupying states:** `HELD (now < holdUntil)`, `SETTLING`, `UNKNOWN`, `ACTIVE (now < exclusiveUntil, or a renewal is SETTLING/UNKNOWN)`. `UNKNOWN` keeps occupying until resolved, because releasing early risks a double rental.

### Renewal
`QUOTED → SETTLING → APPLIED`, with `SETTLING → UNKNOWN` on confirmation timeout (resolved only by reconciling `paymentTxId`, never by a new signature) and `SETTLING/UNKNOWN → QUOTED` only when the txid is definitively absent. A quote that expires before payment becomes `EXPIRED`. Settlement confirmed but the rental no longer `ACTIVE` gives `REFUND_DUE` (a race with expiry or release). **Pending renewal vs expiry (Task 004.2).** While a renewal is `SETTLING`/`UNKNOWN`, the rental is not ended lazily at `exclusiveUntil`: it stays `ACTIVE`, keeps occupying the resource and its token is not revoked, because the payment may have been confirmed on-chain before the expiry. Device access is **not** extended: the token is invalid once `now ≥ exclusiveUntil`. When the renewal resolves: block time `< exclusiveUntil` → `APPLIED` and the same token is valid again until `newUntil`; block time `≥ exclusiveUntil` → `REFUND_DUE`; definitively absent → back to `QUOTED`/`EXPIRED`. In the last two cases the deferred expiry applies at once (`ENDED`, `endedAt = exclusiveUntil`, token revoked, resource free). Release during an unresolved renewal returns 409 `RENEWAL_IN_PROGRESS` and changes nothing. Renewal is refused at quote **and** at pre-settle if `exclusiveUntil − now < RENEW_SAFETY_SEC` (default 45 s ≥ confirmation budget).

### Access token
Valid ⇔ `revokedAt = null ∧ rental.state = ACTIVE ∧ now < rental.exclusiveUntil`. It is checked **live** on every device operation (introspection), so release and expiry take effect immediately.

## 5. Rules
- `computeExpiry(cur, now, d) = (cur > now ? cur : now) + d`, with `d > 0`.
- Activation: `exclusiveUntil = settledAt + durationSec`. The clock starts at settlement, not at reservation. `settledAt` is the confirmed block timestamp (`round-time`) of the verified on-chain transaction, never the facilitator response time (Task 004.1). `settledAt >= holdUntil` → `refund_due`.
- Renewal: `newUntil = computeExpiry(exclusiveUntil, settledAt, durationSec)`. This always extends and never shortens.
- Release: `state = ENDED`, `endedAt = now`, all tokens revoked, the resource is free immediately. No refund (`refundPolicy: "none"`). Idempotent: a repeated release on an ENDED rental returns the stored result and changes nothing.
- Reserve is refused (`OCCUPIED`) if any occupying rental exists for an exclusive resource, **including one held by the same agent** (use renew instead).
- Non-exclusive resources (future): skip the occupancy check; the same lifecycle otherwise applies.

## 6. Invariants (property tests)
- **I1** At most one occupying rental per exclusive resource.
- **I2** Every `ACTIVE`/`ENDED(released|expired)` rental has exactly one confirmed `activation` PaymentEvent whose amount = rental.amount, payTo = resource.payTo, asset = USDC, sender = rental.payer.
- **I3** `PaymentEvent.txId` is unique.
- **I4** For each rental, `exclusiveUntil = activatedAt + durationSec + Σ applied renewal durations` as long as each renewal settled before expiry. In general `exclusiveUntil` is non-decreasing (**I5**).
- **I6** A device operation succeeds ⇔ the token is valid (per §4) at the time of the call.
- **I8** Each Renewal has at most one `paymentTxId` over its lifetime of non-failed attempts; the agent signs at most one transaction per renewalId unless the previous one is proven absent.
- **I9** Reading any rental-specific data requires that rental's renterKey; raw tokens/keys never appear in logs or tool outputs.
- **I7** Σ confirmed payments = Σ (activation + applied renewal amounts) + Σ refund_due/refunded.
