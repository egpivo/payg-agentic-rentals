# PAYG Agentic Rentals

Agentic rental services with x402 payments on Algorand.

## Hackathon objective
Built for the **AlgoBharat Regional Hackathons** (Algorand Foundation), **Agentic Commerce (x402 & Agentic Payments)** track. Submissions close on 2026-12-31 (the DoraHacks countdown shows 18:29 UTC). x402 on Algorand is mandatory, and judging includes proof of TestNet/MainNet transactions. Details and sources: [docs/research/hackathon-requirements.md](docs/research/hackathon-requirements.md).

## Positioning
AI agents should not just *pay for a call*. They should be able to **acquire, hold, use, renew and release** a resource on their own.

This project extends the existing PAYG Rental Protocol (`RentalBase`: exclusivity, `currentRenter`, `exclusiveUntil`, `AccessLib` renewal, pool composition) to AI agents:
- agent-native MCP tools (discover → reserve → activate → renew/release → evidence),
- policy-bounded autonomous spending (patterns from ProofMeter),
- x402 USDC payments on Algorand TestNet,
- a verifiable rental lifecycle that is safe under concurrency (a second agent is rejected *before* it pays).

It is not another API marketplace or spending-limit gateway.

## Status
Research and architecture only. No implementation yet. See `docs/` and `logs/development/`.
