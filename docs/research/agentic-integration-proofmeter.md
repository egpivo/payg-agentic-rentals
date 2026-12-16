# Agentic Integration — ProofMeter

Status: research (Task 002). Read-only inspection.
Repo: `egpivo/proofmeter` (public) @ `9f4c460996b9662d55b24bb9413d721b7f1d5ace` (2026-12-10, "Submission preparation … (#53)"), shallow-cloned into scratch.

Legend: **[V]** verified · **[I]** inferred · **[P]** proposed · **[Q]** unresolved

## 1. Correcting a premise of Task 002
**ProofMeter is not an x402 or Algorand system.** [V `README.md`] It is EVM-based (QDay Aevum Testnet, chain id 44005, token tUSD8). Spending limits are enforced **on-chain by a Solidity `PolicyVault`** (per-transaction cap, session cap, expiry, service allowlist, shared velocity accumulator). Payment is `PolicyVault.pay()`, which emits a `Receipt`. Its "HTTP 402 flow" is ProofMeter's own receipt check, not the x402 `exact` scheme.

Consequence: **ProofMeter's spending *authorization* cannot be reused as-is for Algorand x402.** In x402 `exact` the agent signs a plain USDC `axfer` (see `docs/research/algorand-x402-assessment.md` §3), and no vault contract sits in the path. What carries over is the architecture and several runtime components.

## 2. Inventory [V]
| Area | Path | Key symbols |
|---|---|---|
| MCP server (stdio) | `packages/mcp-server/src/tools.ts` | `createMcpServer(agent)`; tools `list_services`, `get_budget`, `pay_and_call`, `recover_payment`, `get_receipts` |
| Capability tiers | `packages/mcp-server/src/capability.ts` | `ProofmeterCapability = plugin_readonly \| plugin_session \| owner_live`; `allowedTools()`; `PAYMENT_TOOLS`; fail-closed `parseProofmeterCapability` |
| Payment journal | `packages/mcp-server/src/journal.ts` | `PaymentJournal` (SQLite): `insertQuoted`, `transition`, `noteAttempt`, `unresolved`, session lease `acquireLease/renewLease`, `UnresolvedExistsError`; `tx_hash UNIQUE`; states include `quoted, validated, simulated, signed, broadcast_unknown, pending, confirmed, …, reconciliation_required` |
| Signature fuse | `packages/mcp-server/src/signature-fuse.ts` | `persistentSignatureFuse(db, session, limit)`: a hard cap on signatures per session |
| Signer abstraction | `packages/mcp-server/src/signer.ts`, `keystore-signer.ts`, `hosted-signer.ts` | `SessionSigner`, `LiveSigningDisabledError` (viem/EVM) |
| Signing boundary | `packages/mcp-server/src/signing-boundary.ts` | `createLiveSigningBoundary`: before signing, checks chain id, pinned vault, and code hash (EVM-specific) |
| Finality | `packages/mcp-server/src/finality.ts` | `isFinalCanonical` (EVM reorg handling; unnecessary on Algorand) |
| Remote MCP | `apps/cloud-backend/src/remote-mcp/{auth,handler,tools,payments}.ts` | Cloudflare Worker + Durable Object; `auth.ts`: bearer JWT, `REQUIRED_SCOPE="proofmeter.read"`, RS256/ES256, `azp`/`client_id` allowlist (Auth0) |
| Human approval | `apps/cloud-backend/src/approval-flag.ts`, `apps/dashboard/src/tenant/PaymentApprovals.tsx` | `REQUIRE_PAYMENT_APPROVAL` (off by default = autonomous; "1" = per-payment Owner approval in the dashboard) |
| Plugins | `plugins/codex/{plugin.json,mcp.json}`, `plugins/claude-code/skills/proofmeter-usage/SKILL.md`, `plugins/pack.mjs`, `.agents/plugins/marketplace.json` | Codex local plugin (`requires_local_executor`), Claude Code skill, bundle provenance |

## 3. Reuse classification
| Component | Class | Notes |
|---|---|---|
| Capability tiers + fail-closed parsing + per-tier tool lists | **Reuse pattern** (copy ~60 lines) | Map to `rental_readonly` / `rental_session` |
| `PaymentJournal` state machine, lease, `UNIQUE tx_hash`, "unresolved blocks new quote" | **Adapt** | It is the best existing match for x402 unknown outcomes. Remove the EVM columns (nonce, gas, calldata) and add `reservationId`, `paymentGroupHash`, `algoTxId`, `lastValidRound` |
| `SignatureFuse` | **Reuse directly** | Chain-agnostic and SQLite-backed |
| `SessionSigner` interface | **Adapt** | Implement with an Algorand account signer for `@x402/avm` `ExactAvmScheme` |
| `signing-boundary.ts`, `finality.ts`, `PolicyVault` | **Not reusable** | EVM-specific. The Algorand analogue of a signing boundary: pin network CAIP-2, USDC ASA id, the max amount, and a `payTo` allowlist before signing |
| Remote MCP auth (`auth.ts`) | **Reuse pattern** (Phase 4+) | Same Auth0 approach as LongTail |
| Plugin packaging (Codex + Claude Code skill) | **Reuse pattern** | Copy the structure, not the bundle |
| Dashboard approvals | **Not for MVP** | |

## 4. Spending limits on Algorand [P]
ProofMeter's guarantee ("the chain refuses over-budget payments") is lost if limits only live in MCP code. There is a cheap Algorand-native way to keep a strong cap **[P; standard Algorand account semantics, not ProofMeter code]**: each agent runtime pays from a **dedicated session account funded only with its budget** (USDC plus a minimum of ALGO), which the Owner tops up. The chain then caps total spending at the funded balance. Per-transaction caps, allowlists, and velocity are enforced client-side before signing (journal + fuse + policy check). This is weaker than PolicyVault's per-transaction rules, and that should be stated honestly.
