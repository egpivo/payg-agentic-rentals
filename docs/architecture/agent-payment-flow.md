# Agent Payment Flow — Authorization, Settlement, Activation

Status: **proposal** (Task 002). It builds on `rental-payment-lifecycle.md` (Task 001), which stays valid. The changes are listed in §6.

## 1. Three separate concerns
| Concern | Who | Where | Evidence |
|---|---|---|---|
| **Authorization** (may this agent spend X?) | Agent-side MCP | policy + fuse + optional approval, *before signing* | journal row `authorized`, approval id |
| **Settlement** (did money move?) | Facilitator → Algorand | x402 `upfront` settle | confirmed `axfer` txid |
| **Activation** (does the agent hold the resource?) | Rental server | CAS `HELD/SETTLING → ACTIVE` | rental row + (P1) registry app record |

None implies the others. The demo shows all three explicitly.

## 2. Where spending limits are enforced
1. **Hard cap, on-chain:** the session account balance (Owner funds only the budget). [P; Algorand account semantics]
2. **Soft caps, agent-side before signing:** per-transaction max, session total, `payTo` allowlist, asset = USDC 10458941, network = TestNet CAIP-2, and a `SignatureFuse` max count. [A from ProofMeter]
3. **Not at the provider.** The provider can only refuse to quote; it cannot protect the payer's budget.

Human approval: optional, applied when the amount is above a threshold. Autonomy is the point of the track, so the default demo is autonomous within budget, with one scene showing an over-limit request being stopped (`POLICY_DENIED`) or held for approval.

## 3. Binding: reservation ↔ payment ↔ activation
- The 402 for `POST /rentals/{reservationId}/activate` carries `resource` = that URL and `amount` = the reservation's quote.
- The agent journal stores `(reservationId, groupHash, paymentTxId, lastValidRound)` **before** sending `PAYMENT-SIGNATURE`. The txid is deterministic from the signed `axfer`.
- The server `beforeVerify`/`beforeSettle` hook requires: the reservation is `HELD`, `now < holdUntil − SAFETY`, `paymentTxId` is unseen, and the decoded `axfer.sender` equals the reservation's `payer` if one was declared at reserve time.
- After settlement: `UNIQUE(payment_tx_id)` + CAS. The rental row stores the txid, and `get_rental` returns it.

## 4. Replay and duplicate settlement
- Algorand rejects a duplicate txid on chain. The facilitator has no replay cache (Task 001), so the server deduplicates by txid **before verify**, and the agent never re-signs for a reservation that has a journaled txid.
- The same signature replayed to another reservation fails: the amount or resource mismatch makes verify fail, and the txid is already bound.

## 5. Unknown outcomes and reconciliation
- Agent side: `PAYMENT_UNKNOWN` → journal `broadcast_unknown`. `get_rental` / reconcile checks the provider, then algod by txid until `lastValidRound` passes. After that it is definitively not confirmed, so the resource is free to retry with a **new** reservation.
- Provider side: `SETTLING/UNKNOWN` rows are resolved by the reconciler (Task 001 state machine).
- Both sides converge on the chain as the source of truth for "did money move".

## 6. Changes to the Task 001 proposal
1. **Declare the payer at reservation time** (optional `payer` in `reserve_resource`). The server then rejects a payment from a different account, which closes a hole where agent B pays for A's reservation.
2. **Policy check before the hold**, so over-budget agents can't squat.
3. **Hold length ≥ agent approval latency** when approval is enabled. Otherwise use a short hold and approve *before* reserving.
4. **On-chain exclusivity enforcement** stays P2, as the owner directed. A `RentalRegistry` *evidence* app is P1 stretch. Evidence alone satisfies "proof of transactions"; the payment txid is already on-chain.

## 7. Sequence: agent → MCP → server
```mermaid
sequenceDiagram
  participant L as Agent (LLM)
  participant M as Rental Agent MCP
  participant S as Rental Server
  participant F as Facilitator
  participant C as Algorand TestNet
  L->>M: list_resources / get_resource(gpu-1)
  M->>S: GET /resources
  L->>M: reserve_resource(gpu-1, 600, key)
  M->>M: policy: amount ≤ caps?
  M->>S: POST /rentals {payer}
  S-->>M: 201 {reservationId, amount, holdUntil}
  L->>M: activate_rental(rid)
  M->>M: (approval if > threshold); journal quoted
  M->>S: POST /rentals/rid/activate
  S-->>M: 402 requirements
  M->>M: sign axfer; journal signed(txid)
  M->>S: retry + PAYMENT-SIGNATURE
  S->>S: hook: HELD, txid unseen, payer match
  S->>F: settle (upfront)
  F->>C: submit group; confirm
  F-->>S: success txid
  S->>S: CAS → ACTIVE
  S-->>M: 200 rental + PAYMENT-RESPONSE
  M->>M: journal confirmed
  M-->>L: {ACTIVE, exclusiveUntil, evidence}
  L->>M: get_rental(rid)
  M->>C: verify txid
  M-->>L: evidence verified
```
Second agent: `reserve_resource(gpu-1)` returns `OCCUPIED` and no signature is ever produced.
