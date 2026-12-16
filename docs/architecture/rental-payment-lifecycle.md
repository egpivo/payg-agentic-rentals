# Rental ↔ Payment Lifecycle

Status: **proposal** (Task 001). Evidence references point to `docs/research/*`.

## 1. The core problem
On EVM, `useEquipment() payable` checks exclusivity, takes payment and sets `currentRenter` in **one transaction** (`RentalBase._rentalAvailable` + `_startExclusiveRental` + `useService`), so atomicity comes free.

With x402 on Algorand, three operations are separate:
- the facilitator *verifies* (simulate only; no state change),
- the server *grants* (off-chain DB and/or an on-chain app write),
- the facilitator *settles* (submits the `axfer`).

None of the stock components makes these atomic (see the assessment §4 Q6).

## 2. Design A — Payment-first
`GET /rent/gpu-1` → 402 → agent pays → verify → grant.

Failure modes:
| Case | Outcome |
|---|---|
| A1: Two agents both receive the 402 and both pay | Both pass `verify`. The first grant wins. With the `upfront` flow the second agent's payment has **already settled**, so it needs a refund. With the `authorization` flow the second handler returns 409, settlement is cancelled, and no money moves. *Acceptable,* but the losing agent wasted a round trip. |
| A2: The `authorization` flow grants in the handler, then settlement fails | **A rental is granted without payment.** The handler has already flipped state. |
| A3: The `upfront` flow settles, then the grant fails (DB error or a race lost) | Paid but not rented, which needs an automatic refund. |
| A4: A replayed `PAYMENT-SIGNATURE` before the original confirms | Two `verify` calls pass. Without txid dedup, the handler can grant twice. |
| A5: Quoting | The price and duration seen in the 402 can drift from the state at grant time. |

## 3. Design B — Reservation-first
1. `POST /rentals {resourceId, durationSec}` atomically creates `Reservation{id, resourceId, agent?, priceUnits, durationSec, holdUntil = now + HOLD}` **only if** the resource is free (no active rental and no unexpired hold). Otherwise it returns `409`.
2. The client calls `POST /rentals/{reservationId}/activate`, which is x402-protected. The price is derived from the reservation, so the 402 binds `amount`, `payTo` and the `resource` URL containing `reservationId`.
3. The agent pays. The server verifies.
4. On settlement, the server conditionally transitions `HELD → ACTIVE` (where `holdUntil >= settledAt` or a grace period applies), sets `exclusiveUntil = activatedAt + durationSec`, and stores `paymentTxId` (unique).
5. A sweeper (or lazy check on read, mirroring `RentalBase`'s lazy expiry) moves `HELD → EXPIRED` after `holdUntil` and `ACTIVE → ENDED` after `exclusiveUntil`.

Analysis:
- **Reservation expiry / late payment:** with the **`upfront` flow**, settlement happens before the transition. If the hold has expired and the resource has been re-reserved, the server must issue a refund (state `REFUND_DUE`). Mitigation: reject in `beforeVerify`/`beforeSettle` hooks when `now > holdUntil - SAFETY` (SAFETY ≥ confirmation budget, about 10 rounds ≈ 30 s), and choose HOLD > `maxTimeoutSeconds` + confirmation time.
- **Concurrent requests:** serialized at step 1 by a single atomic compare-and-set, for example SQLite `INSERT … WHERE NOT EXISTS (active or held)` inside a transaction, or a unique partial index on `resource_id WHERE state IN ('HELD','ACTIVE')`.
- **Duplicate payment proofs:** `UNIQUE(payment_tx_id)`, plus Algorand's own duplicate-txid rejection at settle. A replay of an already-activated reservation returns the existing rental (idempotent `200`) and does not settle again.
- **Retry semantics:** `activate` is idempotent per `reservationId`. `ACTIVE` returns the same rental; `SETTLING` returns `202` (poll); `EXPIRED` returns `410`.
- **Reconciliation:** a job scans `SETTLING`/`UNKNOWN` rows. It looks up `paymentTxId` on algod/indexer, then moves them to `ACTIVE` (confirmed, hold still valid), `REFUND_DUE` (confirmed, hold lost), or `EXPIRED` (not found after `lastValid`, meaning it can never confirm).
- **Refunds:** a provider-signed `axfer` back to `payer`, recorded with its own txid. MVP: manual or scripted, testnet only.
- **DoS risk:** holds are free to create, so an attacker can squat the GPU. Mitigations: a short HOLD (e.g. 90 s), one live hold per agent address/IP, rate limiting, and optionally requiring a signed agent identity. A paid hold (a small non-refundable fee) is out of MVP scope.

## 4. Recommendation
**Design B (reservation-first) with the x402 `upfront` payment flow, server-side atomic state, and on-chain evidence writes.**

Reasons:
- The reservation removes the A1 race before money moves, so losers get `409` *before* paying.
- `upfront` (settle before the handler) removes A2 (granted without payment). The remaining gap is A3 (paid, then hold lost), which is narrow, detectable and refundable.
- If `upfront` cannot be configured per route [U], the fallback is `authorization` with the handler only *validating* (never granting), plus an `afterSettle` hook that performs the transition. That is semantically equivalent; confirm the hook API in Phase 0.

**Atomicity statement:** the design is *not* atomic. It is **serialized + idempotent + reconcilable**. True atomicity (a group of `[feePayer, axfer, appl(activate)]`) is a Phase 3 experiment and depends on unverified facilitator behaviour.

## 5. State machine
```mermaid
stateDiagram-v2
  [*] --> HELD: POST /rentals (resource free)
  HELD --> SETTLING: activate + verify ok (upfront settle starts)
  HELD --> EXPIRED: now > holdUntil
  SETTLING --> ACTIVE: settled && hold valid
  SETTLING --> REFUND_DUE: settled && hold lost
  SETTLING --> HELD: settle failed (definitively not on chain)
  SETTLING --> UNKNOWN: confirmation timeout
  UNKNOWN --> ACTIVE: reconcile: confirmed & valid
  UNKNOWN --> REFUND_DUE: reconcile: confirmed & hold lost
  UNKNOWN --> EXPIRED: reconcile: past lastValid, not found
  ACTIVE --> ACTIVE: renew (computeExpiry extends)
  ACTIVE --> ENDED: now >= exclusiveUntil
  REFUND_DUE --> REFUNDED: refund axfer confirmed
  ENDED --> [*]
```
A resource is **occupied** while any row is in `{HELD, SETTLING, UNKNOWN, ACTIVE}`. `UNKNOWN` keeps holding the resource until it resolves, because releasing early risks a double rental.

## 6. Invariants (become tests)
- I1: at most one occupying row per exclusive resource at any time.
- I2: every `ACTIVE` row has exactly one confirmed `paymentTxId` with amount = quoted price, receiver = `payTo`, asset = USDC.
- I3: `payment_tx_id` is unique across all rows.
- I4: Σ confirmed payments = Σ revenue(ACTIVE/ENDED) + Σ (REFUND_DUE + REFUNDED).
- I5: `exclusiveUntil` is monotonic for a given rental (renewal never shortens it; fixes the EVM overwrite issue).
- I6: an agent has access iff `state = ACTIVE ∧ now < exclusiveUntil ∧ agent = renter`.

## 7. Renewal, cancellation, refunds
- **Renewal:** `POST /rentals/{id}/renew` (x402). Allowed only for the current renter while `ACTIVE`. Uses `AccessLib.computeExpiry` semantics (extend from the current expiry).
- **Cancellation:** a `HELD` reservation can be cancelled for free. Cancelling an `ACTIVE` rental gives **no refund in the MVP** (state it explicitly; prorated refunds are a later policy).
- **Deposits:** out of MVP. Later, `payTo` = an escrow app, or a second x402 requirement to an escrow account plus an on-chain release rule.
