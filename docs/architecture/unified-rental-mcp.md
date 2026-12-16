# Unified Rental MCP — Tool Interface

Status: **proposal** (Task 002). This is the agent-side stdio MCP (see `plugin-convergence.md` §2).

## 1. Tool set: 5 tools, not 7
| Task 002 candidate | Decision | Why |
|---|---|---|
| `list_resources` | keep | discovery |
| `inspect_resource` | keep, as `get_resource` | includes an *indicative* price per duration |
| `quote_rental` | **merged into `reserve_resource`** | A standalone quote is not binding and can drift. The reservation *is* the binding quote (amount, `payTo`, `holdUntil`), which removes a race and a round trip |
| `reserve_resource` | keep | |
| `activate_rental` | keep | the only paying tool |
| `get_rental_status` + `inspect_payment_evidence` | **merged into `get_rental`** | The evidence belongs to the rental, and one read call is easier for the LLM to sequence correctly |

Fewer, coarser tools reduce mistakes by the LLM. Each tool still maps to exactly one state transition, so auditability is kept.

Common envelope (LongTail `ToolResult` pattern): `{ok:true, data, evidence?, duplicateOf?} | {ok:false, code, error, retryAfterSec?}`. Codes: `NOT_FOUND, OCCUPIED, HOLD_EXPIRED, POLICY_DENIED, APPROVAL_REQUIRED, PAYMENT_FAILED, PAYMENT_UNKNOWN, CONFLICT, UPSTREAM`.

Capabilities (ProofMeter tier pattern, fail-closed): `rental_readonly` = {list, get_resource, get_rental}; `rental_session` = all five.

## 2. Tools

### `list_resources`
- In: `{type?: "gpu"|…, availableOnly?: boolean}`. Out: `[{resourceId, type, exclusive, available, priceFrom, unit}]`
- Read-only, idempotent. Capability: `rental_readonly`. No approval.

### `get_resource`
- In: `{resourceId}`. Out: `{resourceId, exclusive, available, occupiedUntil?, durations:[{sec, amount}], asset:{network, asaId:"10458941", decimals:6}, payTo, holdSeconds}`
- Read-only, idempotent. Capability: `rental_readonly`. No approval.

### `reserve_resource`
- In: `{resourceId, durationSec, idempotencyKey}`. Out: `{reservationId, amount, payTo, holdUntil, state:"HELD"}`
- State-changing on the provider (creates a hold; it does **not** spend money). Capability: `rental_session`. No approval.
- Idempotency: the same `idempotencyKey` plus the same args return the same reservation (`duplicateOf`). Different args with the same key return `CONFLICT`.
- Errors: `OCCUPIED` (another agent holds or rents the resource), `POLICY_DENIED` (amount > per-tx cap, checked *before* the hold to avoid squatting).

### `activate_rental`
- In: `{reservationId}`. Out: `{rentalId, state:"ACTIVE", exclusiveUntil, accessToken, evidence}`
- **Spends money.** Capability: `rental_session`.
- Approval: required when `amount > autoApproveLimit` (owner decision, see ADR-A5; proposed default: autonomous within the per-tx cap). Uses the LongTail `ApprovalManager` pattern in Phase 4; MVP = an MCP elicitation or a config flag.
- Idempotency key = `reservationId`. The client journal holds at most one payment per reservation. A retry after `PAYMENT_UNKNOWN` **never re-signs**: it polls the provider and the chain by txid (ProofMeter "unresolved blocks new quote" rule).
- Internally: policy check → journal `quoted` → HTTP POST → 402 → sign `axfer` (`ExactAvmScheme`) → journal `signed` (txid known from the group before submit) → retry with `PAYMENT-SIGNATURE` → `200` (ACTIVE) / `202` (SETTLING) / errors.

### `get_rental`
- In: `{reservationId | rentalId}`. Out: `{state, renter, exclusiveUntil, payment:{txId, network, asset, amount, payer, payTo, confirmedRound, explorerUrl}, registry?:{appId, box}, verified:{chain:boolean, checkedAt}}`
- Read-only. It may re-verify the txid against algod/indexer (`verified.chain`). Capability: `rental_readonly`.

## 3. Identity in tool calls
- **MCP principal:** the local runtime (`runtimeId`, e.g. `claude-code@host`). For remote use later, Auth0 `sub`.
- **Payer:** the Algorand session account bound to that runtime (ProofMeter "one session key per runtime").
- **Renter (provider view):** the payer address *plus* the reservation's `agentRef` (the runtime id sent as a header). The provider must not treat the payer address alone as identity (Task 002 §D). For the MVP it is only used for "same agent may renew" and audit.
