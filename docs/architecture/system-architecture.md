# System Architecture

Status: **final proposal** (Task 003). Read this first. Details: `rental-domain-model.md`, `agent-provider-interaction.md`.

## 1. Components
```mermaid
flowchart LR
  subgraph AgentMachine[Agent side: user's machine]
    LLM[Agent runtime\nClaude Code / Codex] -->|MCP stdio| MCP
    subgraph MCP[rental-mcp  NEW]
      T[7 tools + operate_device]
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
| **rental-server** (provider layer) | catalogue, pricing, reservation, exclusivity, x402 requirements, pre-settle checks, settlement via facilitator, activation, renewal, release, tokens, introspection, reconciliation | hold agent keys; grant access before settlement is confirmed |
| **rental-domain** (library) | entities, state machines, `computeExpiry`, invariants. Pure, with no I/O | know about HTTP or x402 |
| **device-sim** | deterministic operations; **enforces access by live introspection on every call** | cache token validity |
| **facilitator** (external) | verify (simulate), settle (submit + confirm) | know about rentals |
| **Algorand** | payment finality and evidence | — (no rental app in the MVP) |

## 3. Trust boundary and key custody
- The payer's key lives **only** in the agent-side MCP process (local `.env`, testnet). Every signature comes from there, after the policy check. The provider receives only a signed `axfer` (a transaction it can neither change nor redirect: the facilitator checks `receiver == payTo` and the exact amount).
- The provider holds only its own `payTo` address. Refunds (manual, MVP) are signed by the provider, outside the request path.
- Access tokens are bearer secrets kept inside the MCP. The LLM gets `accessTokenRef` and uses the `operate_device` tool.
- This mirrors ProofMeter's rule "Owner keys are never held by the Worker" (`proofmeter/README.md`) but **does not** reuse PolicyVault (EVM). The hard budget is the session account's funded balance.

## 4. Payment layer: six distinct steps
1. **Authorization** (agent): policy decides whether this agent may pay this amount to this payee. Journal: `authorized`.
2. **Signing** (agent): `ExactAvmScheme` builds `[feePayer?, axfer]`; the txid is known before sending. Journal: `signed`.
3. **Verification** (facilitator): structure + simulate. No state changes anywhere.
4. **Settlement** (facilitator → chain): submit + confirm. **This is the moment money moves.**
5. **Activation/extension** (provider): a DB transaction moves the rental to `ACTIVE` or applies the renewal, conditional on the pre-settle checks still holding.
6. **Reconciliation** (provider and agent): resolves `UNKNOWN` by txid; late settlement gives `refund_due`.

Steps 4 and 5 are **not atomic**. Safety comes from: the reservation lock before payment (losers never pay), pre-settle checks, `UNIQUE(txId)`, the clock starting at settlement, and reconciliation. Residual risk: paid but not activated (a narrow window), which is detected and refunded.

## 5. Evidence layer
| Fact | Evidence type | Verifier |
|---|---|---|
| Payment happened (payer, receiver, asset, amount, round) | **On-chain** USDC `axfer` txid | anyone, via explorer/indexer; the MCP `chainCheck` |
| Payment ↔ rental binding (txid → rentalId/renewalId) | **Provider-attested** (DB) + agent journal (independent record of what it signed for which rentalId) | cross-check of the two journals |
| Activation time, exclusiveUntil, renewal, release | **Provider-attested** | provider API; device logs |
| Exclusivity was enforced | **Behavioural**: the device refuses non-renters (demo) | demo + tests |

We do **not** claim on-chain rental state. Optional later: a `RentalRegistry` app, or provider-signed attestations (ed25519 with the `payTo` key). Neither is needed for the MVP.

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
