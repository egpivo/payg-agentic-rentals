# Product Overview — PAYG Agentic Rentals

## Purpose
Let an AI agent **rent** a resource, not just pay for a request: acquire exclusive access, use it, extend it, and give it back, with each payment made through x402 on Algorand and each step auditable.

## Target users
- **Agent operators** (developers running Claude Code/Codex-style agents) who want their agents to use scarce, exclusive resources (test equipment, lab devices, licensed seats, compute slots) without handing over a full wallet.
- **Resource providers** who already rent equipment by time and want agents as customers without building payments or agent integrations.

## Problem
Pay-per-request payment (the default x402 pattern) assumes each call is independent and the resource is shared. Exclusive resources break that assumption:
- **Exclusivity:** two agents must not both believe they own the device. Payment alone does not prevent that: both can pay.
- **Time:** access starts, lasts, and ends; a paid renewal must extend it and must not reset it.
- **Coordination:** without a reservation, the loser of a race has already paid.
- **Release:** an agent that finishes early should free the resource for others.

## Solution
1. A **rental protocol** derived from the author's existing PAYG rental research (`RentalBase`: exclusive resources, current renter, exclusive-until, renewal by extension).
2. A **reservation-first lifecycle**: reserve (free, short hold) → pay (x402) → active → renew (pay again, extend) → release or expire.
3. A **local agent plugin (MCP)** that holds the agent's Algorand session key, enforces spending policy before signing, journals every payment, and verifies payments on-chain itself.
4. A **provider server** that speaks plain HTTP + x402, enforces exclusivity, and authorizes device access live.

## Differentiators
- **Lifecycle, not pay-per-call:** reserve, renew and release are first-class operations.
- **Losers never pay:** concurrency is resolved before money moves.
- **Key custody stays with the agent:** the provider never holds payer keys.
- **Policy before signature:** caps and allowlists are enforced agent-side, with a hard cap from the funded session account.
- **Honest evidence:** the payment is on-chain; rental state is provider-attested and labelled as such.
- **Built on prior work:** the domain comes from a published four-article PAYG series and a tested Solidity codebase (see `docs/research/original-payg-architecture.md`).

## Out of scope (MVP)
Marketplace and provider onboarding, deposits and escrow, automatic refunds, future-dated bookings, bundles and multi-provider checkout, on-chain rental registry, MainNet.
