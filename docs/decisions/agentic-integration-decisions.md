# Agentic Integration Decisions (Task 002)

Status: **Proposed**, pending owner approval. The Task 001 ADRs remain. Resolved from Task 001: Q3 deadline = 2026-12-31 (timezone unknown; plan for Dec 30); Q2 = server enforces exclusivity, on-chain enforcement is P2 (owner directive).

## ADR-A1 — MCP lives on the agent side; the provider is plain HTTP + x402
- Evidence: x402 is an HTTP protocol (`@x402/hono` middleware). ProofMeter's trust model never lets the server hold agent keys (`proofmeter/README.md`, "Owner keys are never held by the Worker").
- Alternative: a provider-hosted MCP that pays. Rejected because it gives custody of payer keys to the provider.

## ADR-A2 — Do not reuse ProofMeter PolicyVault; reuse its runtime patterns
- Evidence: PolicyVault is EVM (Aevum chain 44005). x402 `exact` on AVM is a direct `axfer`.
- Reuse: `PaymentJournal` (adapt), `SignatureFuse` (direct), capability tiers (pattern), `SessionSigner` (adapt), plugin layout (pattern).
- Hard budget = a funded session account. Stating honestly that it is weaker than PolicyVault is part of the pitch.

## ADR-A3 — No new identity provider; no auth for local stdio in the MVP
- Evidence: both repos already use Auth0 (`longtail src/mcp/auth0.ts`, `proofmeter apps/cloud-backend/src/remote-mcp/auth.ts`).
- The MVP demo is local stdio, so the OS user is the principal. Remote MCP with Auth0 is Phase 4+ only if time remains.

## ADR-A4 — 5 tools (quote folded into reserve; status+evidence merged)
See `unified-rental-mcp.md` §1.

## ADR-A5 — Approval: autonomous within budget by default
- The track is about autonomous agent payments. Approval only above a threshold. **[Owner decision]**

## ADR-A6 — Copy, don't depend
- LongTail is private, so copied code goes in with provenance headers. ProofMeter is MIT, so the same applies.

## ADR-A7 — Phase order: prove P0 payment first, MCP second
- I disagree with Task 002's ordering (MCP adapter as Phase 1). The only hard hackathon requirement is a working x402 TestNet payment, so it is proven first with a plain script.

## Owner decisions needed
1. Approve ADR-A1 (agent-side MCP; provider has no MCP in the MVP).
2. The approval default (A5) and the per-tx cap value for the demo.
3. Is the `RentalRegistry` evidence app (P1) in or out? I recommend it only after E1–E6 pass.
4. Which DoraHacks track or regional event the BUIDL is submitted under; the submission timezone.
5. Which TestNet accounts to use: you create and fund 3 (provider, agent A, agent B) locally. I will never handle the mnemonics.
6. Is the hosted GoPlausible facilitator acceptable?

## ADR-A8 — Demo scenario: not "GPU marketplace"; lifecycle is the headline
- Context: ComputeX (#48065) is a pay-per-job GPU marketplace on the same track (owner/GPT reading of the listing; not reviewed by me).
- Decision (proposed): the protocol stays resource-agnostic (`resourceType` is config). The demo resource is **an exclusive piece of equipment the agent itself uses during the demo** (a "lab/test device" with a mock control endpoint only the renter's token can call), not a GPU and not a meeting room.
  - Rationale against a meeting room: the original PAYG rental has **no future bookings/calendar** (`payg-rental-services` article; immediate-start only), and an agent renting a room "now" is a weak story. Showing *use* is also hard.
  - Rationale against a GPU: it overlaps ComputeX, and judges would compare job vs lease.
- Demo must show the full lifecycle, which no listed competitor claims: reserve → pay → use → **renew** (extends, AccessLib semantics) → **early release** or expiry → second agent rejected while held, then succeeds after release.
- Adds 2 MCP tools at P1: `renew_rental` (pays; idempotency key `rentalId+renewSeq`) and `release_rental` (no refund in MVP). Total: 7 tools.
- **Owner decision:** final scenario wording. Changing it later is a config change, not an architecture change.

## ADR-A9 — TrustMesh as a reference only
- Its claim of atomic multi-payment groups is relevant to our unverified Phase 4 atomic `[axfer, appl]` idea. Study its code before relying on it; do not adopt it based on the description.
