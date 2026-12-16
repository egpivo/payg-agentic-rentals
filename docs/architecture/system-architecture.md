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
    RS[rental-server  NEW\nHono + @x402/hono]
    Dom[rental-domain  NEW\nport of RentalBase/AccessLib]
    DB[(SQLite)]
    Rec[reconciler]
    Dev[device-sim  NEW\nHTTP control API]
  end
  X -->|HTTP + PAYMENT-SIGNATURE| RS
  T -->|Bearer token| Dev
  Dev -->|introspect| RS
  RS --> Dom --> DB
  RS -->|verify/settle| Fac[x402 facilitator\nGoPlausible hosted]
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

> **Status: target order, NOT implementation-ready.** This order is normative. *How* it maps onto `@x402/hono@2.34.0` (an `upfront` flow, a before/after-settle hook, or neither) is **unverified until the Phase 0 spike** runs against the pinned package. Until then, every mechanism statement below is *pending validation*.

Agent side, before any request is paid:
1. **Authorization** (agent policy): caps, allowlist, asset, network, fuse. Journal: `authorized`.
2. **Signing** (agent): `ExactAvmScheme` builds `[feePayer?, axfer]`. The txid is computed and journaled as `signed` **before** the payload is sent. From here on this rentalId/renewalId is bound to this txid (§ renewal idempotency in `agent-provider-interaction.md` §2.2).

Provider side, for `POST /rentals/{id}/activate` and `POST /renewals/{id}/pay`, strictly in this order:
3. **Verification** (facilitator `verify`): structural checks + simulate. No state changes anywhere. Failure → 402, nothing recorded.
4. **Pre-settlement validation** (provider, one DB transaction): the target is in the payable state (`HELD` / `QUOTED`), `now < holdUntil − SAFETY` (or `now < quoteUntil ∧ exclusiveUntil − now ≥ RENEW_SAFETY`), `axfer.sender == declared payer`, amount and `payTo` match the bound quote, txid not in `PaymentEvent`, and (renewal) `Renewal.paymentTxId` is null or equal to this txid. If everything passes: state → `SETTLING`, record txid (`UNIQUE`). Failure → 409/410, **settle is never called**, so no money moves.
5. **Settlement** (facilitator `settle`): submit + wait for confirmation (the facilitator source waits up to 10 rounds). **This is the moment money moves.** Outcomes: confirmed → step 6; definitively failed → back to `HELD`/`QUOTED` and clear the txid; timeout or error → `UNKNOWN` (202 to the client).
6. **Activation / extension** (provider, one DB transaction, re-checks state): `SETTLING → ACTIVE` with `exclusiveUntil = settledAt + d`, or renewal `SETTLING → APPLIED` with `newUntil = computeExpiry(…)`. Only now are the accessToken issued and the response's success body built. If the hold/rental was lost in between → `refund_due`.
7. **Reconciliation** (provider job + agent on retry/restart): any `SETTLING`/`UNKNOWN` record is resolved by looking up its txid on algod/indexer. Confirmed in time → step 6. Confirmed late → `refund_due`. Failed **only** when both hold: (a) the current round is past the transaction's `lastValid`, so it can never be included, and (b) a lookup of the txid on algod/indexer confirms it is absent. Only then may the agent sign a new transaction for that rental/renewal. A timeout, a 5xx, a 202, or "not found yet" before `lastValid` never allows re-signing.

Mechanism (decided by Phase 0):
- **Preferred:** the x402 middleware's settle-first configuration with a hook that can run step 4 between verify and settle. *Pending validation.*
- **Documented fallback (manual facilitator settlement):** the route is *not* wrapped by the paywall middleware. Our handler reads the `PAYMENT-SIGNATURE` header, calls the facilitator's `verify` (step 3), runs step 4, calls the facilitator's `settle` (step 5), then step 6, and writes the `PAYMENT-RESPONSE` header itself, using `@x402/core` types and the `HTTPFacilitatorClient`. This keeps the exact order above regardless of middleware behaviour. It is chosen if the spike cannot place step 4 before settle or step 6 after it.
- **Rejected:** the SDK's default "authorization" ordering, where the handler runs before settlement (verified in source, Task 001).

Steps 5 and 6 are **not atomic**. Safety comes from: the reservation lock before payment (losers never pay), step 4, `UNIQUE(txId)`, the clock starting at settlement, and step 7. Residual risk: paid but not activated (a narrow window), which is detected and refunded.

## 5. Evidence layer
| Fact | Evidence type | Verifier |
|---|---|---|
| Payment happened (payer, receiver, asset, amount, round) | **On-chain** USDC `axfer` txid | anyone, via explorer/indexer; the MCP `chainCheck` |
| Payment ↔ rental binding (txid → rentalId/renewalId) | **Provider-attested** (DB) + agent journal (independent record of what it signed for which rentalId) | cross-check of the two journals |
| Activation time, exclusiveUntil, renewal, release | **Provider-attested** | provider API; device logs |
| Exclusivity was enforced | **Behavioural**: the device refuses non-renters (demo) | demo + tests |

We do **not** claim on-chain rental state, and we do not claim that a third party can verify *who held the device when* without trusting the provider. A verifier can check on-chain that the payments happened; the binding of a payment to a rental and the rental's times are the provider's record (Task 003.1). Optional later: a `RentalRegistry` app, or provider-signed attestations (ed25519 with the `payTo` key). Neither is needed for the MVP.

## 6. Repository layout (implementation target)
```
packages/rental-domain/     entities, state machines, computeExpiry, invariants (pure TS + property tests)
apps/rental-server/         Hono, routes (§1 of interaction doc), x402 config, hooks, SQLite, reconciler
apps/device-sim/            device control API, introspection client
packages/rental-mcp/        MCP server, tools, policy, journal, signer, chain checker
plugins/claude-code/        plugin manifest + skills/rent-equipment/SKILL.md
plugins/codex/              plugin.json + mcp.json (P1)
scripts/demo/               two-agent demo runner, evidence printer
```
Stack: TypeScript, Node ≥ 20, `@x402/{core,fetch,avm,hono}@2.34.0` pinned, `algokit-utils` pinned exactly, `@modelcontextprotocol/sdk`, SQLite (`node:sqlite` or better-sqlite3). No Algorand smart contract in the MVP.

## 7. Resource-agnostic by construction
The only device-specific code is `apps/device-sim`. The domain, server and MCP treat `type`, `operations` and `pricing` as data. A space, a GPU slot or a digital seat is just another catalogue entry plus a control adapter.
