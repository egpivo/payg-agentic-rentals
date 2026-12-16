# PAYG Agentic Rentals

**AI agents can already pay per API call. PAYG Agentic Rentals lets them *rent*: reserve an exclusive resource, pay in USDC over x402 on Algorand, use it, renew it, and release it, without ever paying for something another agent already holds.**

Built for the **AlgoBharat Regional Hackathons**, Agentic Commerce (x402 & Agentic Payments) track. Submissions close on 2026-12-31 (18:29 UTC per the DoraHacks countdown). Details: [hackathon requirements](docs/research/hackathon-requirements.md).

## Why
Pay-per-request breaks down for exclusive resources, such as test equipment, lab devices or licensed seats. Only one agent may hold the resource, access has a start and an end, renewal must extend paid time, and the loser of a race must not end up paying. The rental rules come from the author's earlier PAYG Solidity protocol (`RentalBase`, `AccessLib`); see [original PAYG architecture](docs/research/original-payg-architecture.md).

## How it works
```
Agent (Claude Code / Codex)
  └─ local Rental MCP  ── policy check → signs USDC axfer with its own Algorand session key
        │  HTTP + x402
        ▼
  Rental server  ── reserve (hold) → verify/settle via facilitator → activate / renew / release
        │                                          │
        ▼ introspect                               ▼
  Device control API (exclusive)          Algorand TestNet (payment evidence)
```
- **Lifecycle:** reserve → activate (pay) → use → renew (pay, extends) → release or expire.
- **Losers never pay:** a second agent gets `OCCUPIED` before any payment is requested.
- **Key custody:** the payer key stays on the agent side; the provider only sees signed transfers.
- **Evidence:** payments are on-chain and checked by the agent; rental state is provider-attested (no on-chain rental registry in the MVP).

## Docs
- Product: [overview](docs/product/product-overview.md) · [narrative](docs/product/product-narrative.md) · [positioning](docs/product/competition-positioning.md)
- Architecture: [system](docs/architecture/system-architecture.md) · [agent↔provider + tools](docs/architecture/agent-provider-interaction.md) · [domain model](docs/architecture/rental-domain-model.md)
- Demo: [storyboard](docs/demo/demo-storyboard.md)
- Decisions: [consolidated ADRs](docs/decisions/product-architecture-decisions.md)
- Research history: `docs/research/`, `logs/development/`

## Status
Architecture proposed and awaiting owner review. No implementation yet.
