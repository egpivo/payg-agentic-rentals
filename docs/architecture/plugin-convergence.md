# Plugin Convergence — ProofMeter + LongTail → Agentic Rentals

Status: **proposal** (Task 002). Evidence: `docs/research/agentic-integration-{proofmeter,longtail}.md`.

## 1. Capability matrix
Reuse legend: **D** = copy directly · **P** = reuse pattern/architecture · **A** = adapt code · **N** = new

| Capability | ProofMeter @9f4c460 | LongTail @dc8f5e5 | Rental requirement | Reuse |
|---|---|---|---|---|
| MCP interface | stdio `createMcpServer` (`packages/mcp-server/src/tools.ts`) + remote Worker | remote Worker MCP (`src/mcp/remote.ts`) + plugin `.mcp.json` | stdio MCP for the demo agents | **P** (ProofMeter stdio shape) |
| Authentication | Auth0 bearer JWT for remote (`remote-mcp/auth.ts`) | Auth0 JWKS RS256 (`src/mcp/auth0.ts`) | None for local stdio; Auth0 for remote (later) | **P** (later) |
| Authorization | capability tiers `plugin_readonly/plugin_session/owner_live` (`capability.ts`) | scopes `longtail.read/routing_probe` → `allowedTools` | `rental.read` vs `rental.pay` | **P** |
| Agent identity | session EOA per runtime, authorized on PolicyVault | Auth0 `sub` = `Principal` | principal (runtime id) + payer account (Algorand session account) | **A** |
| Tool discovery | fixed tool list | Cordis manifests + `resolve_capabilities` | the MCP `tools/list` is enough | **P** (manifests optional) |
| Payment | EVM `PolicyVault.pay()` + Receipt | none | x402 `exact` AVM via `@x402/fetch` + `ExactAvmScheme` | **N** (glue) |
| Spending limits | **on-chain** (PolicyVault) + signature fuse | budget = request counts, not money | per-tx cap, session cap, `payTo`/asset allowlist; funded session account as a hard cap | **A** (fuse D; policy N) |
| Human approval | `REQUIRE_PAYMENT_APPROVAL` + dashboard | `ApprovalManager` with browser URL, exact-args binding | optional above a threshold | **A** (P1) |
| Idempotency | `requestId` journal, `tx_hash UNIQUE` | `idempotencyKey` → `duplicateOf` | `reservationId` as the key for activate; `UNIQUE(paymentTxId)` server-side | **P** |
| Concurrency | session lease (`acquireLease`), one unresolved payment per session | DO-serialized state | per-resource CAS on the provider; client lease per session | **P** + **N** |
| Evidence | `Receipt` events, `get_receipts`, journal | `EvidenceRef` (`longtail.evidence/v1`) | `RentalEvidence` with txid + explorer link + reservation | **A** |
| Agent Skill | `plugins/claude-code/skills/proofmeter-usage/SKILL.md` | `plugins/longtail-research/skills/*/SKILL.md` | `rent-a-resource` skill | **P** |
| Client compat | Codex (local plugin), Claude Web (remote) | Claude Code plugin, remote MCP | Claude Code + Codex via stdio | **P** |

## 2. The key structural point
x402 is **HTTP between the payer and the provider**. MCP is **the agent's tool interface**. They sit on different sides:

- **Provider side:** the Rental Server (HTTP API + x402 middleware + rental domain). It does not need MCP.
- **Agent side:** the Rental Agent MCP (stdio plugin). It holds the payer account, enforces spending policy, speaks x402 to the provider, and records a journal. This is where the ProofMeter and LongTail patterns belong.

Task 002 frames a single "Rental MCP" that does everything. I disagree: putting payment signing inside a provider-hosted MCP would mean **the provider holds the agent's keys**. That inverts ProofMeter's own trust model, in which the Owner key is never held by the server. A read-only provider MCP for discovery is fine later (Phase 4+).

## 3. Component diagram
```mermaid
flowchart LR
  subgraph AgentHost[Agent host: Claude Code / Codex]
    LLM[Agent] -->|MCP stdio| RMCP
    subgraph RMCP[Rental Agent MCP  NEW]
      Tools[tools: list/get/reserve/activate/get_rental]
      Policy[spend policy  A: ProofMeter capability+fuse]
      Journal[(payment journal  A: ProofMeter PaymentJournal)]
      X402C[x402 client  @x402/fetch + ExactAvmScheme]
      Signer[Algorand session account signer  N]
    end
  end
  RMCP -->|HTTPS + PAYMENT-SIGNATURE| RS
  subgraph RS[Rental Server  NEW]
    API[REST API] --> MW[x402 middleware upfront  @x402/hono]
    API --> Dom[Rental domain  RentalBase semantics]
    Dom --> DB[(SQLite: reservations, UNIQUE txid)]
    Recon[reconciler]
  end
  MW --> Fac[Facilitator  GoPlausible]
  Fac --> Chain[(Algorand TestNet)]
  Recon --> Chain
  Dom -. P1 .-> App[RentalRegistry app  Algorand Python]
```

## 4. Repository structure (proposed)
```
apps/rental-server/        Hono + @x402/hono + rental domain + reconciler           NEW
packages/rental-domain/    RentalBase/AccessLib/SplitLib semantics, state machine    NEW (ports PAYG)
packages/rental-mcp/       stdio MCP: tools, policy, journal, x402 client, signer   NEW (+ patterns from PM/LT)
packages/shared/           schemas (zod), ToolResult envelope, RentalEvidence        NEW (LT pattern)
contracts/rental-registry/ Algorand Python evidence app                              NEW (P1, stretch)
plugins/claude-code/, plugins/codex/  plugin manifests + SKILL.md                     PATTERN from PM/LT
scripts/demo/              two-agent demo, evidence verifier                          NEW
```
Code copied from ProofMeter (MIT) or LongTail carries a provenance header naming the source repo, path, and SHA.

## 5. Staged plan (15 days to 2026-12-31; buffer kept)
| Phase | Deliverables | Depends | Acceptance | Risks | Focused time |
|---|---|---|---|---|---|
| 0 Spikes | Script: pay 0.01 test USDC via `@x402/fetch` against a local `@x402/hono` server using the `upfront` flow; confirm the hook API; facilitator works on TestNet | funded TestNet accounts (owner) | a confirmed txid | facilitator down; alpha algokit | 1–1.5 d |
| 1 Rental server | domain (RentalBase/AccessLib port), SQLite CAS, reservation state machine, `/resources`, `/rentals`, `/activate` (x402), reconciler, invariant tests | P0 | AC2–AC9, I1–I6 | hook semantics | 3 d |
| 2 Rental Agent MCP | 5 tools, policy + fuse + journal (adapted from ProofMeter), Algorand signer, envelope (LongTail) | 1 | E1–E6, E8 | MCP SDK/plugin packaging | 2.5 d |
| 3 Evidence | `get_rental` chain verification; README tx list; (stretch) RentalRegistry Puya app | 1–2 | E5, AC12 | Puya toolchain time | 1–2 d |
| 4 Demo | Claude Code + Codex plugins, SKILL.md, two-agent script, video, README positioning | 2–3 | E6, E11, E12 | recording time | 1.5 d |
| Buffer | | | | | 2–3 d |

Total ≈ 9–11 focused days. If behind schedule on Dec 26, cut Codex (E11), the registry app, and approval.
