# Architecture Proposal — Agentic Rental Protocol on Algorand

Status: **proposal** (Task 001). The lifecycle details are in `rental-payment-lifecycle.md`. The evidence is in `docs/research/`.

## 1. Principles
1. The rental domain is the product. x402 is an adapter.
2. Keep the original PAYG boundaries: accounting core → rental domain → variants → composition (`docs/research/original-payg-architecture.md` §1).
3. Put on-chain only what needs trustless verification or auditability. Do not port every Solidity contract.
4. Use no atomicity claims without proof: correctness comes from serialization, idempotency and reconciliation.

## 2. Module boundaries

| Module | Responsibility | Where | Origin |
|---|---|---|---|
| **PAYG Core** | Price quoting, revenue records, splits (`SplitLib`), refund ledger | Off-chain (TS) for the MVP; on-chain splitter later | `PayAsYouGoBase`, `SplitLib` |
| **Rental Domain** | `Resource{exclusive, available}`, reservations, `currentRenter`/`exclusiveUntil`, `computeExpiry`, state machine | Off-chain **authority** (DB with atomic CAS) plus an on-chain mirror | `RentalBase`, `AccessLib`, variants |
| **x402 Adapter** | Route requirements, `upfront` flow, hooks binding `reservationId` ↔ `paymentTxId`, PAYMENT-RESPONSE | Off-chain (`@x402/hono` + `@x402/avm` 2.34.0) | new |
| **Algorand Adapter** | algod/indexer reads, txid confirmation lookup, writes to the evidence app, refund `axfer` | Off-chain client + **one small Algorand Python app** | new |
| **Provider Interface** | `isAvailable()`, `deliver(rental)` (e.g. issue a short-lived GPU access token), `revoke()` | Off-chain; one GPU mock provider for the MVP | new |
| **Composition Layer** | Bundles/pools over several providers; `hasPoolAccess`-style gating | Off-chain later; on-chain only if pool splits must be trustless | `PoolRegistry`, `RentalBundle` |
| **Evidence Layer** | Append-only event log (DB) + on-chain `RentalActivated` records (app box + log) referencing `paymentTxId` | Hybrid | events in all contracts |

### On-chain vs off-chain decision
- **On-chain (MVP):** the USDC payment itself (x402) and a `RentalRegistry` app. Only the operator can call `record_activation(resource_id, renter, until, payment_txid)` and `record_end(...)`. Each resource has a box holding `(renter, until, payment_txid)` and the app emits logs. This makes rentals **auditable**: anyone can join a box/log to the payment transaction on the indexer. It does **not** make them atomic.
- **Off-chain (MVP):** reservations, concurrency control, the state machine, delivery, reconciliation and refunds. Reason: holds are high-frequency and short-lived, putting them on-chain costs fees and box MBR, and the stock x402 client cannot add app calls to the payment group (assessment §4 Q6).
- **Later (Phase 3):** move authority on-chain by making the app enforce exclusivity (`assert box.until <= now or box.renter == sender`) and attempt an atomic group `[feePayer, axfer → app/provider, appl activate]` with a custom client scheme. Prerequisite: confirm the facilitator accepts it.

## 3. Component view
```mermaid
flowchart LR
  Agent[AI agent\n@x402/fetch + ExactAvmScheme] -->|HTTP| API
  subgraph Server[Rental resource server]
    API[REST API] --> X402[x402 adapter\n@x402/hono upfront]
    API --> Domain[Rental domain\nreservations + state machine]
    Domain --> DB[(SQLite/Postgres\natomic CAS, unique txid)]
    Domain --> Core[PAYG core\nquote, revenue, refunds]
    Domain --> Prov[Provider interface\nGPU mock]
    Recon[Reconciler / sweeper] --> DB
    Recon --> AlgoA
    Domain --> AlgoA[Algorand adapter]
  end
  X402 -->|verify/settle| Fac[Facilitator\nGoPlausible or self-hosted]
  Fac --> Algod[(Algorand TestNet)]
  AlgoA -->|record_activation| App[RentalRegistry app\nAlgorand Python, boxes]
  App --- Algod
  AlgoA -->|lookup txid| Idx[(Indexer)]
```

## 4. Main sequence (happy path)
```mermaid
sequenceDiagram
  participant A as Agent
  participant S as Rental server
  participant F as Facilitator
  participant C as Algorand
  A->>S: POST /rentals {resource:gpu-1, duration:600}
  S->>S: CAS: free? → HELD (holdUntil=now+90s)
  S-->>A: 201 {reservationId, price, holdUntil}
  A->>S: POST /rentals/{rid}/activate
  S-->>A: 402 PAYMENT-REQUIRED {exact, USDC 10458941, amount, payTo}
  A->>S: POST /rentals/{rid}/activate + PAYMENT-SIGNATURE
  S->>S: beforeVerify: rid HELD & now < holdUntil-SAFETY; txid unused
  S->>F: verify → settle (upfront)
  F->>C: submit group, wait ≤10 rounds
  F-->>S: {success, transaction: txid, payer}
  S->>S: CAS HELD/SETTLING→ACTIVE, until=now+600, store txid
  S->>C: app call record_activation(gpu-1, payer, until, txid)
  S->>S: provider.deliver() → access token
  S-->>A: 200 {rental, accessToken} + PAYMENT-RESPONSE
  Note over S: at until: ACTIVE→ENDED, provider.revoke(), record_end
```
Failure sequences (two agents competing, late payment, confirmation timeout) follow `rental-payment-lifecycle.md` §3/§5.

## 5. AVM / Algorand Python notes
- Algorand Python (Puya) with AlgoKit is the official toolchain for the app. ARC-4 methods; `BoxMap[UInt64, RentalRecord]`.
- Box MBR is funded in ALGO by the operator. Each resource adds about 2.5k + 400×(key+value bytes) µAlgo **[U; confirm in docs]**.
- `Global.latest_timestamp` gives on-chain time. Expiry is checked lazily (as in `RentalBase`), so no cron is needed on-chain.
- Payment verification inside the app (Phase 3) is possible with `gtxn` access to the `axfer` in the same group (asset, amount, receiver).

## 6. Mapping the five rental models
| Original | New design |
|---|---|
| EquipmentPayPerUse (exclusive) | **MVP**: fixed-duration exclusive rental |
| SpacePayPerUse | Same lifecycle, `exclusive=true` always |
| SpaceSubscription (+deposit) | Renewal via `computeExpiry`; deposit = second requirement to escrow (Phase 3) |
| DigitalPayPerUse | Non-exclusive: no reservation needed; the default `authorization` flow; quantity priced in the 402 |
| RentalBundle / Pool | Composition layer: reserve **all** exclusive members atomically in the DB (fixing the EVM gap where bundles don't lock members); pay one `payTo` and split off-chain, or an on-chain splitter |
