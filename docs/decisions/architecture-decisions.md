# Architecture Decision Records (initial)

Status: all ADRs **Proposed**, pending owner review.

## ADR-001 — Reservation-first lifecycle
- **Decision:** reserve (atomic CAS, short hold), then pay through x402, then activate. Payment-first is rejected for exclusive resources.
- **Evidence:** the x402 verify/settle/handler steps are separate (`@x402/hono` `payment-verified` → `next()` → `processSettlement`). The facilitator has no rental awareness (`@x402/avm` `exact/facilitator`).
- **Alternatives:** payment-first (race on paid losers; grant-without-pay in the authorization flow); an on-chain atomic group (unverified).
- **Open:** hold length; anti-squatting policy.

## ADR-002 — Use the x402 `upfront` flow (settle before granting)
- **Decision:** settle before the state transition. Fallback: `authorization` flow with the transition in an `afterSettle` hook.
- **Evidence:** `PAYMENT_FLOWS.upfront = {settleBeforeHandler: true}` in `@x402/core@2.34.0` `server/index.js`. In the default flow the handler runs before settlement.
- **Risk:** the per-route configuration API is not yet verified [U].

## ADR-003 — Off-chain authority, on-chain evidence (MVP)
- **Decision:** the DB is authoritative for reservations and exclusivity. A small Algorand Python `RentalRegistry` app records activations for auditing.
- **Evidence:** the stock client builds only `[feePayer?, axfer]` (`exact/client` `createPaymentPayload`), so an app call cannot join the payment group without a custom scheme.
- **Alternative:** full on-chain exclusivity with an atomic group, deferred to Phase 3 (the facilitator accepts arbitrary client-signed transactions in code, but this is untested and hosted policy is unknown).
- **Trade-off:** trust in the operator for exclusivity, mitigated by public evidence records.

## ADR-004 — Bind payment to rental via URL + unique txid
- **Decision:** the `reservationId` goes in the x402 resource path, and `UNIQUE(payment_tx_id)` is stored server-side.
- **Evidence:** the SDK fixes the note to `x402-payment-v2-<ts>`, so there is no server nonce. Algorand rejects duplicate txids. The facilitator has no replay cache.

## ADR-005 — USDC on TestNet, SDK 2.34.0 pinned
- **Decision:** `@x402/{core,fetch,avm,hono}@2.34.0`, network `ALGORAND_TESTNET_CAIP2`, ASA 10458941. Pin `algokit-utils` exactly (it is an alpha).

## ADR-006 — Port `AccessLib`/`SplitLib` semantics; fix renewal overwrite
- **Decision:** port `computeExpiry`/`isValid`/`calculateSplits` to TS (and Puya later). Use extend-on-renew for exclusive pay-per-use as well.
- **Evidence:** `SpacePayPerUse.useSpace` / `EquipmentPayPerUse.useEquipment` overwrite `exclusiveUntil`, which can shorten paid time.

## ADR-007 — Facilitator choice
- **Proposed:** start with the hosted GoPlausible facilitator for speed, and keep `x402-examples/facilitator/basic` (self-hosted) as a fallback.
- **Open:** the owner decides whether hackathon judging needs a self-hosted facilitator.

## Unresolved questions (owner)
- Q1: There are only four articles. Was a separate "payg-subscriptions" article intended, or is the article-contracts post the subscription article?
- Q2: Is off-chain authority with on-chain evidence acceptable for the MVP, or must exclusivity be enforced on-chain from day one?
- Q3: What are the remaining hackathon days and the submission deadline?
- Q4: Refund policy: automatic scripted refunds on testnet, or manual?
- Q5: Is agent identity needed (a signed agent key, or just the payer address)? It affects anti-squatting.
- Q6: Hosted vs self-hosted facilitator; is a fee-payer sponsor needed?
- Q7: Stack: Hono + SQLite acceptable? Puya/AlgoKit for the app?
