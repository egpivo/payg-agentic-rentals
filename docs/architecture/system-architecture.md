# System Architecture

Status: **final proposal** (Task 003). Read this first. Details: `rental-domain-model.md`, `agent-provider-interaction.md`.

## 1. Components
```mermaid
flowchart LR
  subgraph AgentMachine[Agent side: user's machine]
    LLM[Agent runtime\nClaude Code / Codex] -->|MCP stdio| MCP
    subgraph MCP[rental-mcp  NEW]
      T[8 MCP tools]
      Pol[spend policy + signature fuse\npattern: ProofMeter]
      J[(payment journal SQLite\nadapted: ProofMeter PaymentJournal)]
      Sig[Algorand session account signer\n@x402/avm ExactAvmScheme]
      X[x402 client\n@x402/fetch]
      V[chain checker\nalgod/indexer]
    end
  end
  subgraph Provider[Provider side]
    RS[rental-server  NEW\nHono + @x402/core HTTP helpers\nmanual verify → claim → settle\nHTTPFacilitatorClient]
    Dom[rental-domain  NEW\nport of RentalBase/AccessLib]
    DB[(SQLite)]
    Rec[reconciler]
    Dev[device-sim  NEW\nHTTP control API]
  end
  X -->|HTTP + PAYMENT-SIGNATURE| RS
  T -->|Bearer token| Dev
  Dev -->|introspect| RS
  RS --> Dom --> DB
  RS -->|1. verify\n2. settle (after txid claim)| Fac[x402 facilitator\nGoPlausible hosted]
  Fac --> Algo[(Algorand TestNet\nUSDC ASA 10458941)]
  V --> Algo
  Rec --> Algo
```

## 2. Responsibilities and boundaries
| Module | Owns | Must not |
|---|---|---|
| **Agent runtime** | intent, tool sequencing | see private keys or access tokens |
| **rental-mcp** (agent layer) | discovery, reserve/activate/renew/release calls, **payment authorization** (policy, caps, allowlist, fuse, optional approval), **signing** with the session account, payment journal, evidence verification | trust provider claims about payments without a chain check |
| **rental-server** (provider layer) | catalogue, pricing, reservation, exclusivity, x402 requirements, verify → pre-settlement validation → settlement via facilitator, activation, renewal, release, tokens, introspection, reconciliation | hold agent keys; grant access before settlement is confirmed |
| **rental-domain** (library) | entities, state machines, `computeExpiry`, invariants. Pure, with no I/O | know about HTTP or x402 |
| **device-sim** | deterministic operations; **enforces access by live introspection on every call** | cache token validity |
| **facilitator** (external) | verify (simulate), settle (submit + confirm) | know about rentals |
| **Algorand** | payment finality and evidence | — (no rental app in the MVP) |

## 3. Trust boundary and key custody
- The payer's key lives **only** in the agent-side MCP process (local `.env`, testnet). Every signature comes from there, after the policy check. The provider receives only a signed `axfer` (a transaction it can neither change nor redirect: the facilitator checks `receiver == payTo` and the exact amount).
- The provider holds only its own `payTo` address. Refunds (manual, MVP) are signed by the provider, outside the request path.
- Two provider-issued secrets per rental, both opaque, both stored only as SHA-256 on the provider (Task 003.1):
  - **`renterKey`**: issued at reservation (`POST /rentals`). Required for every control-plane call on that rental: `GET /rentals/{id}`, activate, renewal quote/pay, release. It stays valid read-only after the rental ends, so evidence can still be fetched. A rentalId alone is never authentication.
  - **`accessToken`**: issued at activation. Device operations only. Dies on release or expiry (checked live by introspection).
- **Raw secrets never reach the LLM or any log.** MCP tool outputs carry only `rentalId` and `accessTokenRef` (a non-secret label). The provider, device and MCP log tokens as a hash prefix (`tok:3f9a…`) at most. HTTP access logs drop `Authorization` and `X-Renter-Key` headers.
- **Local persistence (agent side).** The MCP keeps secrets in a separate file, `~/.payg-rental/secrets.json`, created with mode `0600` (owner read/write only), apart from the journal. The journal holds only the rentalId and the token hash, so it can be shown or exported. Writes go to a temp file followed by a rename, so they are atomic. The file is **permission-restricted but not encrypted**: any process running as the same OS user, or anyone with disk access, can read it. That is acceptable for TestNet secrets only. Encryption at rest or OS keychain storage is a later hardening step and is not claimed for the MVP.
- **Recovery after MCP restart.** On start, the MCP loads the secrets file. For each entry it calls `GET /rentals/{id}` with the renterKey. If the rental is `ACTIVE`, the entry is kept. For an `UNKNOWN`/`SETTLING` journal entry, the MCP reconciles first (§4 step 7) and never re-signs. **Known MVP limitation: a lost accessToken cannot be reissued.** The rental stays valid (and keeps occupying the resource) until it expires or is released; the renter can still read it, renew it and release it with the renterKey. This is not a silent failure: `operate_device` returns `NO_ACCESS_TOKEN` with a message naming this limitation, and the MCP reports the condition at startup. A reissue endpoint authenticated by the renterKey is deferred.
- **Cleanup.** After `release_rental`, after observed expiry (`ENDED`), or on startup for rentals already ended, the MCP deletes the accessToken. It keeps the renterKey until the session is closed so evidence reads still work; on session close both are deleted.
- **`operate_device` takes exactly `{rentalId, operation}`.** The schema has `additionalProperties: false`, so no token, URL or header can be passed in. The MCP looks the token up by rentalId and calls only the configured device base URL.
- This mirrors ProofMeter's rule "Owner keys are never held by the Worker" (`proofmeter/README.md`) but **does not** reuse PolicyVault (EVM). The hard budget is the session account's funded balance.

## 4. Payment layer: execution order (Task 003.1)

> **Status: order normative; mechanism verified in Phase 0** (manual facilitator settlement, see below). Phase 1 requirements: `docs/research/phase0-results.md` §6.

Agent side, before any request is paid:
1. **Authorization** (agent policy): caps, allowlist, asset, network, fuse. Journal: `authorized`.
2. **Signing** (agent): `ExactAvmScheme` builds `[feePayer?, axfer]`. The txid is computed and journaled as `signed` **before** the payload is sent. From here on this rentalId/renewalId is bound to this txid (§ renewal idempotency in `agent-provider-interaction.md` §2.2).

Provider side, for `POST /rentals/{id}/activate` and `POST /renewals/{id}/pay`, strictly in this order:
3. **Verification** (facilitator `verify`): structural checks + simulate. No state changes anywhere. Failure → 402, nothing recorded.
4. **Pre-settlement validation** (provider, one DB transaction): the target is in the payable state (`HELD` / `QUOTED`), `now < holdUntil − SAFETY` (or `now < quoteUntil ∧ exclusiveUntil − now ≥ RENEW_SAFETY`), `axfer.sender == declared payer`, amount and `payTo` match the bound quote, txid not in `PaymentEvent`, and (renewal) `Renewal.paymentTxId` is null or equal to this txid. If everything passes: state → `SETTLING`, record txid (`UNIQUE`). Failure → 409/410, **settle is never called**, so no money moves.
5. **Settlement** (facilitator `settle`): submit + wait for confirmation (the facilitator source waits up to 10 rounds). **This is the moment money moves.** Outcomes: confirmed → step 6; definitively failed → back to `HELD`/`QUOTED` and clear the txid; timeout or error → `UNKNOWN` (202 to the client).
6. **Activation / extension** (provider, one DB transaction, re-checks state): `SETTLING → ACTIVE` with `exclusiveUntil = settledAt + d`, or renewal `SETTLING → APPLIED` with `newUntil = computeExpiry(…)`. Only now are the accessToken issued and the response's success body built. If the hold/rental was lost in between → `refund_due`.
7. **Reconciliation** (provider job + agent on retry/restart): any `SETTLING`/`UNKNOWN` record is resolved by looking up its txid on algod/indexer. Confirmed in time → step 6. Confirmed late → `refund_due`. Failed **only** when both hold: (a) the current round is past the transaction's `lastValid`, so it can never be included, and (b) a lookup of the txid on algod/indexer confirms it is absent. Only then may the agent sign a new transaction for that rental/renewal. A timeout, a 5xx, a 202, or "not found yet" before `lastValid` never allows re-signing.

Mechanism (decided by Phase 0, owner-approved 2026-12-17; see `docs/research/phase0-results.md`):
- **Primary: manual facilitator settlement.** The route is *not* wrapped by the paywall middleware. Our handler returns `402` + `PAYMENT-REQUIRED`, reads `PAYMENT-SIGNATURE`, calls the facilitator's `verify` (step 3), runs step 4 (atomic txid claim → `SETTLING`), calls `settle` (step 5), then step 6, and writes `PAYMENT-RESPONSE`, using `@x402/core` HTTP helpers and `HTTPFacilitatorClient`. Verified on TestNet (Phase 0, transfer 2).
- **Reference only: middleware upfront + `onBeforeSettle`.** Works (Phase 0, transfer 1), but upfront skips facilitator verify, hook aborts can only return 402, and hooks lack request-scoped rental context. ~~Preferred mechanism~~ — **superseded**.
- **Rejected:** the SDK's default "authorization" ordering, where the handler runs before settlement (verified in source, Task 001).

Steps 5 and 6 are **not atomic**. Safety comes from: the reservation lock before payment (losers never pay), step 4, `UNIQUE(txId)`, the clock starting at settlement, and step 7. Residual risk: paid but not activated (a narrow window), which is detected and refunded.

## 5. Evidence layer
| Fact | Evidence type | Verifier |
|---|---|---|
| Payment happened (payer, receiver, asset, amount, round) | **On-chain** USDC `axfer` txid | anyone, via explorer/indexer; the MCP `chainCheck` |
| Payment ↔ rental binding (txid → rentalId/renewalId) | **Provider-attested** (DB) + agent journal (independent record of what it signed for which rentalId) | cross-check of the two journals |
| Activation time, exclusiveUntil, renewal, release | **Provider-attested** | provider API; device logs |
| Exclusivity was enforced | **Behavioural**: the device refuses non-renters (demo) | demo + tests |

**Chain evidence rules (Task 004.1).**
- *Network identity first.* Before any chain answer is used, the server checks that algod (`/v2/transactions/params` `genesis-hash`) and the indexer (`/v2/blocks/{health round}` `genesis-hash`) both report the TestNet genesis hash. Indexer health must also report `is-migrating: false` and `db-available: true`. Any doubt (wrong hash, missing field, non-200, unreachable, migrating) fails closed: the answer is treated as an error, never as absence.
- *Absence is one observation (Task 004.2).* The transaction is looked up with `GET /v2/transactions?txid={txid}`. Its `transactions` list and `current-round` come from the same response, so an empty list is judged at the round at which that backend computed it. Definitive absence needs: HTTP 200, an integer `current-round`, an explicitly empty `transactions` array, verified identity, algod not holding the tx in its pool, algod `last-round > lastValid` and that `current-round > lastValid` (strict). A missing or malformed field, more than one result, an HTTP error or a timeout is an error. A round `≤ lastValid` is not definitive. The payment stays `unknown` and the resource stays occupied. Limitation: an empty search result carries no genesis hash, so the identity check is still a separate request; behind a load balancer it could reach another backend. That risk is reduced, not eliminated.
- *Block time is canonical.* `settledAt` is the `round-time` of the confirmed, verified transaction, in both the request path and the reconciler. A facilitator success is stored separately (`settle_response`, `facilitator_settled_at`) and is not enough to activate. If chain evidence is not available yet, the request answers 202, the payment stays `unknown`, the resource stays occupied, and the reconciler finishes it without calling settle again.
- *Disagreement is surfaced, not resolved.* If the facilitator reported success but the verified chain says otherwise (absent after `lastValid`, or a field mismatch), the payment stays unresolved and an `evidence.discrepancy` entry is logged.
- *Full identity match.* A chain transaction counts only if txid, sender, receiver, asset and amount all match, in every path (including backfill).
- *Idempotent replay.* The stored `PAYMENT-RESPONSE` is returned again on successful idempotent retries of activation and renewal. Signed payment payloads are not retained.

We do **not** claim on-chain rental state, and we do not claim that a third party can verify *who held the device when* without trusting the provider. A verifier can check on-chain that the payments happened; the binding of a payment to a rental and the rental's times are the provider's record (Task 003.1). Optional later: a `RentalRegistry` app, or provider-signed attestations (ed25519 with the `payTo` key). Neither is needed for the MVP.

## 6. Repository layout (implementation target)
```
packages/rental-domain/     entities, state machines, computeExpiry, invariants (pure TS + property tests)
apps/rental-server/         Hono, routes (§1 of interaction doc), manual x402 settlement, SQLite, reconciler
apps/device-sim/            device control API, introspection client
packages/rental-mcp/        MCP server, tools, policy, journal, signer, chain checker
plugins/claude-code/        plugin manifest + skills/rent-equipment/SKILL.md
plugins/codex/              plugin.json + mcp.json (P1)
scripts/demo/               two-agent demo runner, evidence printer
```
Stack: TypeScript, Node ≥ 22, SQLite (`node:sqlite`). No Algorand smart contract in the MVP.
- **Provider side (Phase 1):** `hono@4`, `@hono/node-server`, `@x402/core@2.34.0` (HTTP header helpers, `x402ResourceServer` for requirement building, `HTTPFacilitatorClient`), `@x402/avm@2.34.0` (server scheme registration, transaction decoding). The provider does **not** use `@x402/hono` middleware on its payment routes; that remains a Phase 0 reference only.
- **Agent side (later phases):** `@x402/fetch@2.34.0` + `@x402/avm@2.34.0` client scheme, `@modelcontextprotocol/sdk`. `@x402/fetch` is used provider-side only as a dev dependency for interoperability tests.

## 7. Resource-agnostic by construction
The only device-specific code is `apps/device-sim`. The domain, server and MCP treat `type`, `operations` and `pricing` as data. A space, a GPU slot or a digital seat is just another catalogue entry plus a control adapter.
