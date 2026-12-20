# Agent ↔ Provider Interaction — MCP Tools, HTTP API, Sequences

Status: **final proposal** (Task 003). Entities are defined in `rental-domain-model.md`.

## 1. Provider HTTP API (rental server)
All bodies are JSON. Header `X-Agent-Ref: <runtime label>` is for audit only. 🔒 = x402-protected.

| Method & path | Auth | Purpose | Responses |
|---|---|---|---|
| `GET /resources` | none | catalogue | 200 `Resource[]` (+ `occupiedUntil?`) |
| `GET /resources/{resourceId}` | none | details | 200 `Resource`, 404 |
| `POST /rentals` | **client-generated renterKey** (`X-Renter-Key`, Task 005.1) | reserve. Body `{resourceId, durationSec, payer, idempotencyKey}` | 201 `{rentalId, state:"HELD", amount, payTo, asset, holdUntil}` (the renterKey is **never** returned); 200 same body + `duplicateOf` on an idempotent repeat with the same agentRef, idempotencyKey, arguments **and** renterKey; 409 `CONFLICT` (same idempotencyKey with a different renterKey or different arguments; or a renterKey already bound to another reservation); 409 `OCCUPIED {occupiedUntil}`; 401 missing key; 400 `INVALID_RENTER_KEY`; 422 invalid duration; 423 `UNAVAILABLE` |
| `POST /rentals/{rentalId}/activate` 🔒 | renterKey + x402 | pay + activate | 402 requirements; 200 `{rental, accessToken, payment}`; 200 repeat of an ACTIVE rental (no token re-issue; returns `accessTokenIssued:true`); 202 `SETTLING`; 410 `HOLD_EXPIRED`; 409 `PAYER_MISMATCH` |
| `GET /rentals/{rentalId}` | **renterKey required** (`X-Renter-Key`). The rentalId alone is never enough | status + evidence | 200 `RentalView`; 401 missing key; 404 for a wrong key or unknown id (no existence oracle) |
| `POST /rentals/{rentalId}/renewals` | renterKey | renewal quote. Body `{durationSec, idempotencyKey}` | 201 `{renewalId, amount, quoteUntil, currentUntil, projectedUntil}`; 409 `NOT_ACTIVE` / `TOO_CLOSE_TO_EXPIRY` |
| `POST /renewals/{renewalId}/pay` 🔒 | renterKey + x402 | pay renewal | 402; 200 `{renewal:{state:"APPLIED", previousUntil, newUntil}, payment}`; 202 `SETTLING`/`UNKNOWN`; 200 repeat with the same txid returns the stored result; 409 `RENEWAL_PAYMENT_EXISTS` (a different txid for a renewal already bound to one); 410 `QUOTE_EXPIRED`; 409 `NOT_ACTIVE` |
| `POST /rentals/{rentalId}/access-token/rotate` | renterKey (`X-Renter-Key`, hash + constant-time compare) | recover access after a lost activation response (A3-P1-1, §1.2). No body | 200 `{rentalId, state:"ACTIVE", exclusiveUntil, accessToken, issuedAt}`, a **new** token; every earlier token of the rental is invalid. 401 missing key; 404 wrong key / unknown id; 409 `PAYMENT_IN_PROGRESS` (SETTLING/UNKNOWN) · `PAYMENT_NOT_CONFIRMED` · `NOT_ACTIVE` (HELD, or period over with a renewal pending) · `RENTAL_ENDED` (released/expired) · `TOKEN_REVOKED`. Never pays, never settles |
| `POST /rentals/{rentalId}/release` | renterKey | end early | 200 `{state:"ENDED", endReason:"released", endedAt, refund:{amount:"0", policy:"none"}}`. Idempotent: the first call moves `ACTIVE → ENDED` and revokes tokens; any repeat returns the same stored ENDED result (same `endedAt`) with no further side effects; 409 `NOT_ACTIVE` only if the rental never became ACTIVE |
| `POST /rentals/{rentalId}/cancel` | renterKey | cancel an unpaid hold (Task 007.3) | 200 `{state:"EXPIRED", endReason:"cancelled", endedAt}`; idempotent (repeat returns the same end state with `duplicateOf`); 409 `NOT_CANCELLABLE` once a payment was claimed (SETTLING/UNKNOWN/ACTIVE/ENDED) |
| `POST /internal/introspect` | device shared secret | token check | 200 `{active, rentalId, resourceId, exclusiveUntil}` |

Public catalogue data (`/resources`) needs no auth. Everything about a specific rental (payer, payments, times) needs the renterKey. A signed payer proof (`X-Payer-Proof`) as an alternative is deferred. Secret headers are stripped from all logs.

Device control API (a separate process; simulated test equipment):

| Method & path | Auth | Behaviour |
|---|---|---|
| `GET /device/{resourceId}/status` | none | `{resourceId, busy, model, firmware}`. Never reveals the renter |
| `POST /device/{resourceId}/operations` | `Authorization: Bearer <accessToken>` | introspects **every call**. 200 `{operation, result, sequence, rentalId, at}` (deterministic, e.g. `measure` → seeded reading); 401 missing token; 403 `RENTAL_NOT_ACTIVE` / `WRONG_RESOURCE` |

x402 route config (provider): `{scheme:"exact", network: ALGORAND_TESTNET_CAIP2, payTo, price: <dynamic from rental/renewal>, extra:{asset:"10458941"}}`, with the execution order verify → pre-settlement validation → settle → activation → reconciliation defined in `system-architecture.md` §4. Mechanism: **manual facilitator settlement** (Phase 0, owner-approved); the route is not wrapped by the paywall middleware, but emits standard `402`/`PAYMENT-REQUIRED` and `PAYMENT-RESPONSE` headers so stock `@x402/fetch` clients work.

Provider pre-settlement validation (step 4, runs after verify and before settle): the target rental/renewal is in the payable state; `now < holdUntil − SAFETY` (activation) or `now < quoteUntil ∧ exclusiveUntil − now ≥ RENEW_SAFETY` (renewal); decoded `axfer.sender == rental.payer`; txid not already in `PaymentEvent`.

### 1.1 Implementation notes (Phase 1)
Error bodies are `{error: CODE, message, ...details}`. Codes added by the implementation (no documented code was removed or changed):

| Route | Status / code | When |
|---|---|---|
| any rental route | 401 `UNAUTHORIZED` / 404 `NOT_FOUND` | missing renterKey / wrong key or unknown id (identical body) |
| reserve | 400 `INVALID_RENTER_KEY` | `X-Renter-Key` is not 32 bytes in canonical base64url without padding (43 chars) |
| `POST /rentals` | 422 `INVALID_PAYER`, 400 `BAD_REQUEST` | payer is not a valid Algorand address / missing fields |
| activate, renewal pay | 402 `WRONG_ASSET` · `WRONG_AMOUNT` · `WRONG_RECEIVER` · `INVALID_NETWORK` · `INVALID_PAYLOAD` · `UNSIGNED_PAYMENT` · `NO_MATCHING_REQUIREMENTS` · `VERIFY_FAILED` | signed transaction or facilitator verification fails; always with a fresh `PAYMENT-REQUIRED`; nothing is claimed or settled |
| activate | 409 `PAYMENT_IN_PROGRESS` · `ALREADY_ACTIVE` · `NOT_PAYABLE` | a different payment while one is unresolved / after activation / rental ended |
| activate, renewal pay | 409 `TX_ALREADY_USED` · `TX_FAILED` | txid bound to another target / txid proven absent (sign a new one) |
| release | 409 `PAYMENT_IN_PROGRESS` | the activation payment is SETTLING/UNKNOWN (A3 review P2; previously reported as `NOT_ACTIVE`) |
| release | 409 `RENEWAL_IN_PROGRESS` | a renewal payment is SETTLING/UNKNOWN; retry after it is resolved (Task 004.2) |
| activate, renewal pay | 202 `{state: "SETTLING"\|"UNKNOWN", txId}` | outcome unresolved; resolved only by reconciliation |
| activate | 410 `HOLD_EXPIRED` + `refund: {status:"due", txId}` | payment confirmed after the hold expired |
| renewal pay | 409 `NOT_ACTIVE` + `refund: {status:"due", txId}` | renewal confirmed after the rental stopped |
| renewal quote | 409 `RENEWAL_IN_PROGRESS` | an earlier renewal payment is unresolved |
| activate (no payment header) on an ACTIVE rental | 200 | returns the rental; the access token is delivered here once if it was not delivered yet (e.g. after reconciliation) |
| device operations | body `{operation}` (`op` accepted); 422 `UNSUPPORTED_OPERATION`; 503 `INTROSPECTION_UNAVAILABLE` (fails closed) | |

### 1.2 Access-token lifecycle, rotation and retry after response loss (A3-P1-1, 2026-12-20)

- **Storage.** The provider stores only `sha256(token)` (`access_tokens.token_hash`); `rental_id` is UNIQUE, so a rental has at most one token row. The plaintext token exists only in the HTTP response and in the agent's 0600 secrets store.
- **Issue.** The first `activate` response for an ACTIVE rental carries `accessToken`; later activate calls return `accessTokenIssued:true` without a token (unchanged).
- **Rotation (recovery).** Since only a hash is stored, the original token cannot be returned. `POST /rentals/{id}/access-token/rotate` instead generates a new token and swaps the stored hash in place inside one IMMEDIATE SQLite transaction. Old tokens stop introspecting as active at once, and exactly one valid token exists at any time. Concurrent rotations serialize and the last one wins (all others are already invalid). Allowed only for the renterKey holder while the rental is ACTIVE, within its period, with a **confirmed** activation payment.
- **Idempotency.** There is no request id. Each successful call returns a new token and invalidates all earlier ones. If the response is lost, call again. Rotation has no payment side effects, so retrying is always safe.
- **Revocation.** Release and expiry revoke the token (`revoked_at`); a revoked rental cannot rotate (`RENTAL_ENDED` / `TOKEN_REVOKED`).
- **Logging.** The token is never logged, traced (`app_trace` records only `token.rotated` + rentalId) or put in error bodies.
- **MCP agent.** `activate_rental` never reports a usable activation without a stored token. If the payment is confirmed but no token arrived, it calls rotate once (no payment, no signature) and stores the new token. On failure it returns `TOKEN_RECOVERY_FAILED` (retryable; calling `activate_rental` again re-tries the rotation only). `release_rental` refuses with `PAYMENT_PENDING` while the activation payment is signed/submitted/unknown.

## 2. MCP tools (agent-side, stdio)
Envelope: `{ok:true, data, duplicateOf?} | {ok:false, code, message, retryable, details?}`.

**Implemented in Task 005.2 (`apps/rental-mcp`):** `list_resources`, `get_resource`, `get_rental` and `reserve_resource`. Capability `readonly` (default) exposes the three read tools. `reserve` must be enabled explicitly (`PAYG_MCP_CAPABILITY=reserve` + `PAYG_PAYER_ADDRESS`) and adds `reserve_resource`; it places a HOLD only, with no payment and no signing.
- `reserve_resource` input: `{requestId, resourceId, durationSec}`. **`requestId` is supplied by the caller and is the end-to-end idempotency key (Task 005.2.1).**
  - The same requestId with the same arguments always resolves to the same reservation, including after success, a lost MCP response or a restart: a stored result is replayed without a new request.
  - The same requestId with different arguments gives `CONFLICT`, and nothing is sent.
  - A new reservation needs a new requestId.
- `reserve_resource` data: `{requestId, rentalId, state, amount, payTo, asset, holdUntil, replayed}`. `replayed: true` means the result comes from an earlier attempt with this requestId.
- Outcomes:
  - A refusal counts as definitive only when it is a JSON body in the provider's `{error: CODE}` shape with a known refusal code (`OCCUPIED`, `UNAVAILABLE`, `INVALID_*`, `NOT_FOUND`, `BAD_REQUEST`).
  - Any other 4xx, for example from a proxy or load balancer, leaves the request pending with its credentials.
  - `reserved` is terminal: a delayed timeout or refusal never regresses it.
- Local error codes:
  - `READ_ONLY`: reservation is disabled.
  - `PERSISTENCE_FAILED`: the credentials could not be stored, so nothing was sent.
  - `PROVIDER_MISMATCH`: the secrets store is bound to another provider URL, or predates binding. Nothing is sent, and the MCP refuses to start.
  - `CONFLICT`: the requestId was reused with different arguments, or the provider reports a key mismatch; needs manual review.
  - `RESERVATION_PENDING` (retryable): outcome unknown; call again with the same requestId, which resends the same request with the same credentials.
  - `NO_CREDENTIAL`: `get_rental` for a rental this MCP did not reserve.
  - `REDIRECT_REFUSED`: the provider answered with a redirect, which is never followed.
  - `UPSTREAM_TIMEOUT` / `UPSTREAM_UNAVAILABLE` / `INVALID_UPSTREAM_RESPONSE`: network failure or a response that failed validation.
  - Provider codes (`OCCUPIED`, `CONFLICT`, `NOT_FOUND`, …) are passed through with a short message only.
- The policy pre-check (per-tx cap, session budget) and the journal belong to the payment tools and are not part of this task.
Capabilities: `rental_readonly` = {list_resources, get_resource, get_rental}; `rental_session` = all eight. Payment tools: activate_rental, renew_rental.

| # | Tool | Input | Output (`data`) | Side effects | Idempotency | Payment | Errors |
|---|---|---|---|---|---|---|---|
| 1 | `list_resources` | `{type?, availableOnly?}` | `[{resourceId,type,title,exclusive,available,occupiedUntil?,priceFrom,durations}]` | none | n/a | none | `UPSTREAM` |
| 2 | `get_resource` | `{resourceId}` | `Resource` + `policyCheck:{withinPerTxCap, remainingSessionBudget}` | none | n/a | none (shows prices + `refundPolicy`) | `NOT_FOUND` |
| 3 | `reserve_resource` | `{resourceId, durationSec}` | `{rentalId, state:"HELD", amount, payTo, holdUntil}` | provider HELD row; journal `reserved` | the MCP generates `idempotencyKey` and a fresh renterKey and persists both **before** sending; a retry resends exactly the same pair → `duplicateOf` (Task 005.1) | none. **Policy pre-check: refused if amount > per-tx cap or > remaining budget** | `OCCUPIED`, `POLICY_DENIED`, `UNAVAILABLE`, `INVALID_DURATION` |
| 4 | `activate_rental` | `{rentalId}` | `{rentalId, state:"ACTIVE", exclusiveUntil, accessTokenRef, payment:{txId, amount, explorerUrl}}` | **signs + spends**; provider ACTIVE; token stored in MCP (never shown raw to the LLM) | key = rentalId. Journal allows ≤ 1 signature per rentalId; a retry after unknown re-polls and **never re-signs** | yes (bound quote) | `POLICY_DENIED`, `APPROVAL_REQUIRED`, `HOLD_EXPIRED`, `PAYMENT_FAILED`, `PAYMENT_UNKNOWN` (retryable via get_rental) |
| 5 | `get_rental` | `{rentalId}` | `RentalView` (§3) + `chainCheck` per payment | read; the MCP attaches the stored renterKey (only rentals this MCP reserved are readable); may query algod/indexer | n/a | none | `NOT_FOUND`, `NO_CREDENTIAL` |
| 6 | `renew_rental` | `{rentalId, durationSec}` | `{renewalId, previousUntil, newUntil, payment:{txId,…}}` | quote + **signs + spends**; provider extends | see §2.2: one renewalId ↔ at most one txid; an unresolved renewal is reconciled before any new quote | yes; new PaymentEvent | `NOT_ACTIVE`, `TOO_CLOSE_TO_EXPIRY`, `QUOTE_EXPIRED`, `POLICY_DENIED`, `PAYMENT_*` |
| 7 | `release_rental` | `{rentalId, confirm: true}` | `{state:"ENDED", endedAt, refund:{amount:"0", policy:"none"}, unusedSec}` | provider ENDED, token revoked, local accessToken deleted (first call only) | idempotent: a repeat returns the existing ENDED result, `duplicateOf` set, no duplicate side effects | none. The tool description and output **state that no refund is given** | `NOT_ACTIVE` |

| 8 | `operate_device` | `{rentalId, operation}` only (`additionalProperties:false`; `operation ∈ resource.operations`) | `{operation, result, sequence, at}` | the MCP looks up the accessToken by rentalId and calls the configured device URL; no payment | n/a (operations are not retried automatically) | none | `NO_ACCESS_TOKEN`, `RENTAL_NOT_ACTIVE`, `WRONG_RESOURCE`, `UNSUPPORTED_OPERATION` |

**`operate_device` is the 8th tool (accepted, Task 003.1).** Capability `rental_session` = all eight. Token handling follows `system-architecture.md` §3: raw tokens never appear in any tool output, error message or log.

### 2.2 Renewal idempotency (Task 003.1)
- **One renewalId ↔ at most one payment txid.** The agent journal records `(renewalId, txId)` at signing, before sending. The provider stores `Renewal.paymentTxId` at pre-settlement validation; a different txid for the same renewalId gets `409 RENEWAL_PAYMENT_EXISTS` and is never settled.
- **An unknown outcome never triggers a new signature.** If the pay call times out, returns 202, or the MCP restarts mid-call, the journal entry stays `signed`/`unknown`. `renew_rental` then refuses to create a new quote for that rental and returns `PAYMENT_UNKNOWN` (retryable).
- **Retries reconcile the original transaction first.** A retry of `renew_rental(rentalId, …)` first finds the open journal entry and (a) re-submits the *same* signed payload to `POST /renewals/{renewalId}/pay` (same txid; the provider returns the stored result), or (b) looks the txid up on algod/indexer. The entry is closed as `failed` only when the current round is past the txid's `lastValid` **and** a chain lookup confirms it is absent; only then may a new quote and a new signature follow. The same rule applies to `activate_rental`.
- The quote request itself carries `idempotencyKey = hash(rentalId, durationSec, previousUntil)`, so a repeated quote returns the same renewalId (`duplicateOf`).
- A renewal settled after the rental stopped being `ACTIVE` → `REFUND_DUE` (never applied to a later rental).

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
  M->>M: generate renterKey (32 B, base64url) + idempotencyKey; persist both (0600, atomic)
  M->>S: POST /rentals {payer, idempotencyKey} + X-Renter-Key
  S->>S: BEGIN IMMEDIATE; no occupying row → INSERT HELD (stores SHA-256(renterKey) only)
  S-->>M: 201 {rentalId, amount, holdUntil}
  Note over M,S: response lost → resend the same request with the same renterKey → 200 duplicateOf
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
  M->>S: POST …/activate + PAYMENT-SIGNATURE + X-Renter-Key
  S->>F: verify (simulate; no state change)
  S->>S: pre-settlement validation: HELD, hold ok, sender==payer, txid unseen → SETTLING
  S->>F: settle
  F->>C: submit group, wait ≤10 rounds
  F-->>S: success(txId)
  S->>S: PaymentEvent confirmed; rental ACTIVE; exclusiveUntil=now+300; token
  S-->>M: 200 {rental, accessToken} + PAYMENT-RESPONSE
  M->>M: journal(confirmed, token hash only); token → 0600 secrets file
  M->>C: chainCheck(txId)
```

### 4.3 Renewal and release
```mermaid
sequenceDiagram
  participant M as Local Rental MCP
  participant S as Rental server
  participant D as Device
  M->>S: POST /rentals/rid/renewals {300} (renterKey)
  S-->>M: 201 {renewalId, amount, currentUntil, projectedUntil}
  M->>S: POST /renewals/nid/pay → 402 → sign → retry
  S->>S: verify; pre-settlement validation; settle; newUntil = computeExpiry(exclusiveUntil, now, 300)
  S-->>M: 200 {previousUntil, newUntil, txId}
  M->>D: POST /device/…/operations (accessToken, attached by MCP)
  D->>S: introspect → active
  D-->>M: 200 result
  M->>S: POST /rentals/rid/release (renterKey)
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
