# MVP Acceptance — Exclusive GPU Equipment Rental

Status: **proposal**, pending owner approval. Network: **Algorand TestNet only**, with test USDC (ASA 10458941). No mainnet, no real funds.

## Scope
In: one provider, one exclusive GPU resource (mock delivery = a signed access token checked by a stub endpoint), fixed durations, the reservation-first lifecycle, the x402 `upfront` flow, an on-chain `RentalRegistry` evidence app, a reconciler, and a scripted refund.
Out: marketplace UI, multiple providers, bundles, deposits, subscriptions, prorated cancellation, mainnet.

## Acceptance criteria
Each criterion becomes an automated test (unit or integration against localnet/testnet) unless it is marked *manual*.

**AC1 — Listing.** `GET /resources/gpu-1` returns `{exclusive:true, available:true, priceUnits, unit:"USDC(6dp)", durations:[…], payTo}`.

**AC2 — Reservation.** `POST /rentals {resourceId:"gpu-1", durationSec:600}` on a free resource returns `201 {reservationId, amount, holdUntil}`. A second concurrent request returns `409 RESOURCE_OCCUPIED`. Test: 50 parallel requests produce exactly one 201.

**AC3 — 402 issued.** `POST /rentals/{rid}/activate` without payment returns `402`. The requirements contain `scheme:"exact"`, `network:"algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe"`, `asset:"10458941"`, the `amount` equal to the reservation's quote, and the provider `payTo`.

**AC4 — Payment and activation.** An agent using `@x402/fetch` + `ExactAvmScheme` (2.34.0) completes activation and receives `200 {rentalId, renter, exclusiveUntil, accessToken}` and a `PAYMENT-RESPONSE` with `success:true` and a `transaction` id. The transaction is visible on a testnet explorer with the correct amount, asset and receiver.

**AC5 — Exclusive access.** While the rental is `ACTIVE`, `GET /gpu-1/session` with the renter's token returns 200. Another agent gets 401/403, and its `POST /rentals` returns `409`.

**AC6 — Expiry.** After `exclusiveUntil` (use a 60 s duration in the test), the token is rejected, state = `ENDED`, and a new reservation succeeds.

**AC7 — Hold expiry.** A reservation not paid within `holdUntil` becomes `EXPIRED` and the resource is reservable again. Activation after expiry returns `410` and **no payment is settled** (enforced in the before-settle check).

**AC8 — Idempotency and replay.** Re-sending the same `PAYMENT-SIGNATURE` returns the same rental and causes no second settlement or rental. Using the same signature on a different reservation is rejected. The DB enforces `UNIQUE(payment_tx_id)`.

**AC9 — Settlement failure.** With an insufficient USDC balance, or a facilitator error injected, the result is 402/5xx, the state returns to `HELD` (or `EXPIRED`), and no rental is granted.

**AC10 — Unknown outcome and reconciliation.** Simulate a confirmation timeout. The state becomes `UNKNOWN` and the resource stays occupied. The reconciler resolves it by txid to `ACTIVE`, `REFUND_DUE` or `EXPIRED` within one run.

**AC11 — Late payment refund.** Force "settled after hold lost". The state becomes `REFUND_DUE`, and the scripted refund `axfer` to the payer is recorded as `REFUNDED` with its txid. *(Testnet; may be manual.)*

**AC12 — Auditability.** For every `ACTIVE`/`ENDED` rental, the `RentalRegistry` app box/log contains `(resourceId, renter, until, paymentTxId)`. A script verifies, from chain data alone (indexer), that each record's `paymentTxId` is a confirmed USDC `axfer` of the quoted amount to `payTo` from `renter`.

**AC13 — Invariants.** Property/fuzz tests for I1–I6 in `docs/architecture/rental-payment-lifecycle.md` §6, run with randomized interleavings of reserve, activate, replay, timeout and time-jump operations (mirroring the original Foundry invariant style).

**AC14 — Safety.** No secrets are committed. Test keys are generated locally, testnet only. `.env.example` only.

## Feasibility
Feasible for a small team in roughly **1.5–2.5 weeks** of focused work, because x402 payment is off-the-shelf (demo + SDK) and the new work is ordinary backend state logic plus a small Puya app. The main schedule risks are facilitator availability or behaviour, configuring the `upfront` flow, and the algokit-utils alpha. Fallback: if the on-chain app slips, AC12 can be met with payment transactions plus a signed DB event log. The remaining hackathon time is unknown to me (see Q3 in the decisions document).
