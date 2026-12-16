# Agent ↔ Provider Interaction — MCP Tools, HTTP API, Sequences

Status: **final proposal** (Task 003). Entities are defined in `rental-domain-model.md`.

## 1. Provider HTTP API (rental server)
All bodies are JSON. Header `X-Agent-Ref: <runtime label>` is for audit only. 🔒 = x402-protected.

| Method & path | Auth | Purpose | Responses |
|---|---|---|---|
| `GET /resources` | none | catalogue | 200 `Resource[]` (+ `occupiedUntil?`) |
| `GET /resources/{resourceId}` | none | details | 200 `Resource`, 404 |
| `POST /rentals` | none | reserve. Body `{resourceId, durationSec, payer, idempotencyKey}` | 201 `{rentalId, state:"HELD", amount, payTo, asset, holdUntil}`; 200 same body + `duplicateOf` on idempotent repeat; 409 `OCCUPIED {occupiedUntil}`; 409 `CONFLICT` (same key, different args); 422 invalid duration; 423 `UNAVAILABLE` |
| `POST /rentals/{rentalId}/activate` 🔒 | x402 | pay + activate | 402 requirements; 200 `{rental, accessToken, payment}`; 200 repeat of an ACTIVE rental (no token re-issue; returns `accessTokenIssued:true`); 202 `SETTLING`; 410 `HOLD_EXPIRED`; 409 `PAYER_MISMATCH` |
| `GET /rentals/{rentalId}` | bearer token **or** `X-Payer-Proof`*; MVP: bearer or the rentalId alone (unguessable uuid) | status + evidence | 200 `RentalView` |
| `POST /rentals/{rentalId}/renewals` | bearer | renewal quote. Body `{durationSec, idempotencyKey}` | 201 `{renewalId, amount, quoteUntil, currentUntil, projectedUntil}`; 409 `NOT_ACTIVE` / `TOO_CLOSE_TO_EXPIRY` |
| `POST /renewals/{renewalId}/pay` 🔒 | bearer + x402 | pay renewal | 402; 200 `{renewal:{state:"APPLIED", previousUntil, newUntil}, payment}`; 410 `QUOTE_EXPIRED`; 409 `NOT_ACTIVE` |
| `POST /rentals/{rentalId}/release` | bearer | end early | 200 `{state:"ENDED", endReason:"released", endedAt, refund:{amount:"0", policy:"none"}}`; idempotent |
| `POST /internal/introspect` | device shared secret | token check | 200 `{active, rentalId, resourceId, exclusiveUntil}` |

\*`X-Payer-Proof` (a signed nonce) is deferred; not in the MVP.

Device control API (a separate process; simulated test equipment):

| Method & path | Auth | Behaviour |
|---|---|---|
| `GET /device/{resourceId}/status` | none | `{resourceId, busy, model, firmware}`. Never reveals the renter |
| `POST /device/{resourceId}/operations` | `Authorization: Bearer <accessToken>` | introspects **every call**. 200 `{op, result, sequence, rentalId, at}` (deterministic, e.g. `measure` → seeded reading); 401 missing token; 403 `RENTAL_NOT_ACTIVE` / `WRONG_RESOURCE` |

x402 route config (provider): `{scheme:"exact", network: ALGORAND_TESTNET_CAIP2, payTo, price: <dynamic from rental/renewal>, extra:{asset:"10458941"}}`, using the **upfront** flow (settle before the handler) or the after-settle hook (Phase 0 spike decides; ADR-P5).

Provider pre-settle checks (hook): the target rental/renewal is in the payable state; `now < holdUntil − SAFETY` (activation) or `now < quoteUntil ∧ exclusiveUntil − now ≥ RENEW_SAFETY` (renewal); decoded `axfer.sender == rental.payer`; txid not already in `PaymentEvent`.

## 2. MCP tools (agent-side, stdio)
Envelope: `{ok:true, data, duplicateOf?} | {ok:false, code, message, retryable, details?}`.
Capabilities: `rental_readonly` = {list_resources, get_resource, get_rental}; `rental_session` = all seven. Payment tools: activate_rental, renew_rental.

| # | Tool | Input | Output (`data`) | Side effects | Idempotency | Payment | Errors |
|---|---|---|---|---|---|---|---|
| 1 | `list_resources` | `{type?, availableOnly?}` | `[{resourceId,type,title,exclusive,available,occupiedUntil?,priceFrom,durations}]` | none | n/a | none | `UPSTREAM` |
| 2 | `get_resource` | `{resourceId}` | `Resource` + `policyCheck:{withinPerTxCap, remainingSessionBudget}` | none | n/a | none (shows prices + `refundPolicy`) | `NOT_FOUND` |
| 3 | `reserve_resource` | `{resourceId, durationSec}` | `{rentalId, state:"HELD", amount, payTo, holdUntil}` | provider HELD row; journal `reserved` | key auto-derived = hash(runtime, resourceId, durationSec, minute bucket); repeat → `duplicateOf` | none. **Policy pre-check: refused if amount > per-tx cap or > remaining budget** | `OCCUPIED`, `POLICY_DENIED`, `UNAVAILABLE`, `INVALID_DURATION` |
| 4 | `activate_rental` | `{rentalId}` | `{rentalId, state:"ACTIVE", exclusiveUntil, accessTokenRef, payment:{txId, amount, explorerUrl}}` | **signs + spends**; provider ACTIVE; token stored in MCP (never shown raw to the LLM) | key = rentalId. Journal allows ≤ 1 signature per rentalId; a retry after unknown re-polls and **never re-signs** | yes (bound quote) | `POLICY_DENIED`, `APPROVAL_REQUIRED`, `HOLD_EXPIRED`, `PAYMENT_FAILED`, `PAYMENT_UNKNOWN` (retryable via get_rental) |
| 5 | `get_rental` | `{rentalId}` | `RentalView` (§3) + `chainCheck` per payment | read; may query algod/indexer | n/a | none | `NOT_FOUND` |
| 6 | `renew_rental` | `{rentalId, durationSec}` | `{renewalId, previousUntil, newUntil, payment:{txId,…}}` | quote + **signs + spends**; provider extends | key = hash(rentalId, durationSec, previousUntil), so a retry of the same renewal can't pay twice; journal ≤ 1 signature per renewalId | yes; new PaymentEvent | `NOT_ACTIVE`, `TOO_CLOSE_TO_EXPIRY`, `QUOTE_EXPIRED`, `POLICY_DENIED`, `PAYMENT_*` |
| 7 | `release_rental` | `{rentalId, confirm: true}` | `{state:"ENDED", endedAt, refund:{amount:"0", policy:"none"}, unusedSec}` | provider ENDED, token revoked | idempotent | none. The tool description and output **state that no refund is given** | `NOT_ACTIVE` |

Plus one helper tool, **`operate_device`** `{rentalId, op}`. The MCP attaches the stored token and calls the device API. This keeps the token out of the LLM context. Required capability: `rental_session`. **[Owner decision ADR-P8: counts as the 8th tool, or demo-only via a skill script.]**

Agent-side policy (before any signature): `amount ≤ perTxCap`, `sessionSpent + amount ≤ sessionCap`, `payTo ∈ allowlist` (from config or from first sight + confirm), `asaId = 10458941`, `network = testnet`, signature fuse not exhausted. If `amount > autoApproveLimit`, the result is `APPROVAL_REQUIRED` (MVP: the user re-runs with `approve:true` via the skill; a LongTail-style approval URL comes later).

## 3. `RentalView` (evidence)
```json
{
  "rentalId": "rnt_…", "resourceId": "dev-scope-01", "state": "ACTIVE",
  "payer": "AGENT_A_ADDR", "agentRef": "claude-code@demo-a",
  "activatedAt": 1767000000, "exclusiveUntil": 1767000420, "endedAt": null, "endReason": null,
  "payments": [
    { "kind": "activation", "txId": "TX1…", "payer": "AGENT_A_ADDR", "payTo": "PROVIDER_ADDR",
      "asaId": "10458941", "amount": "50000", "network": "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe",
      "confirmedRound": 123, "explorerUrl": "https://…/tx/TX1…",
      "chainCheck": { "verified": true, "checkedAt": 1767000005 } },
    { "kind": "renewal", "renewalId": "rnw_…", "txId": "TX2…", "previousUntil": 1767000300, "newUntil": 1767000420, "…": "…" }
  ],
  "attestation": { "source": "provider", "onChain": false }
}
```
`chainCheck` is computed **by the agent MCP** against algod/indexer: the transaction exists, it is an `axfer` with matching asset, amount, sender and receiver, and it is confirmed. Everything else is provider-attested (`attestation.onChain: false`).

## 4. Sequences

### 4.1 Agent → provider (discovery + reserve)
```mermaid
sequenceDiagram
  participant L as Agent LLM
  participant M as Local Rental MCP
  participant S as Rental server
  L->>M: list_resources()
  M->>S: GET /resources
  S-->>M: [dev-scope-01 …]
  L->>M: get_resource(dev-scope-01)
  M->>S: GET /resources/dev-scope-01
  M-->>L: pricing, refundPolicy:none, policyCheck ok
  L->>M: reserve_resource(dev-scope-01, 300)
  M->>M: policy pre-check
  M->>S: POST /rentals {payer, idempotencyKey}
  S->>S: BEGIN IMMEDIATE; no occupying row → INSERT HELD
  S-->>M: 201 {rentalId, amount, holdUntil}
```

### 4.2 Reservation → payment → activation
```mermaid
sequenceDiagram
  participant M as Local Rental MCP
  participant S as Rental server
  participant F as Facilitator
  participant C as Algorand TestNet
  M->>S: POST /rentals/rid/activate
  S-->>M: 402 {exact, USDC, amount, payTo}
  M->>M: policy check, journal(quoted)
  M->>M: sign axfer, journal(signed, txId, lastValid)
  M->>S: POST …/activate + PAYMENT-SIGNATURE
  S->>S: pre-settle: HELD, hold ok, sender==payer, txid unseen → SETTLING
  S->>F: verify + settle
  F->>C: submit group, wait ≤10 rounds
  F-->>S: success(txId)
  S->>S: PaymentEvent confirmed; rental ACTIVE; exclusiveUntil=now+300; token
  S-->>M: 200 {rental, accessToken} + PAYMENT-RESPONSE
  M->>M: journal(confirmed); store token
  M->>C: chainCheck(txId)
```

### 4.3 Renewal and release
```mermaid
sequenceDiagram
  participant M as Local Rental MCP
  participant S as Rental server
  participant D as Device
  M->>S: POST /rentals/rid/renewals {300} (bearer)
  S-->>M: 201 {renewalId, amount, currentUntil, projectedUntil}
  M->>S: POST /renewals/nid/pay → 402 → sign → retry
  S->>S: pre-settle checks; settle; newUntil = computeExpiry(exclusiveUntil, now, 300)
  S-->>M: 200 {previousUntil, newUntil, txId}
  M->>D: POST /device/…/operations (bearer)
  D->>S: introspect → active
  D-->>M: 200 result
  M->>S: POST /rentals/rid/release (bearer)
  S-->>M: 200 ENDED, refund 0 (policy none)
  M->>D: operation with same token
  D->>S: introspect → inactive
  D-->>M: 403 RENTAL_NOT_ACTIVE
```

### 4.4 Two-agent concurrency
```mermaid
sequenceDiagram
  participant A as MCP (Agent A)
  participant B as MCP (Agent B)
  participant S as Rental server
  A->>S: POST /rentals dev-scope-01
  B->>S: POST /rentals dev-scope-01
  S->>S: serialized: first INSERT wins
  S-->>A: 201 HELD
  S-->>B: 409 OCCUPIED {occupiedUntil}
  Note over B: no 402 received → nothing to sign; journal shows 0 signatures
  A->>S: activate → ACTIVE … release
  B->>S: POST /rentals dev-scope-01 (retry)
  S-->>B: 201 HELD → activate → ACTIVE
```
