<p align="center"><img src="apps/cloudflare/src/staging/icons/icon-512.png" alt="PAYG logo" width="96"></p>

<h1 align="center">PAYG Agentic Rentals</h1>

<p align="center">
<a href="https://github.com/egpivo/payg-agentic-rentals/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://github.com/egpivo/payg-agentic-rentals/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
<a href="https://github.com/egpivo/payg-agentic-rentals/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fegpivo%2Fpayg-agentic-rentals%2Fbadges%2Fcoverage.json" alt="Coverage"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
<img src="https://img.shields.io/badge/node-%E2%89%A522.13-339933?logo=node.js&logoColor=white" alt="Node ≥ 22.13">
<img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white" alt="TypeScript 5.9">
</p>

<p align="center"><b>Most x402 projects make one call payable. PAYG manages what an agent rents: hold → pay → use → release, even when the rental is built from other rentals.</b></p>

<p align="center">
<a href="https://payg.egpivo.dev">Live demo</a> ·
<a href="https://payg.egpivo.dev/pitch">Pitch</a> ·
<a href="https://www.youtube.com/watch?v=whQJi_HeD0A">Demo video (3:41)</a> ·
<a href="https://youtu.be/H5p2Bp3wejw">Race Update 01 (1:50)</a> ·
<a href="docs/submission/evidence-map.md">Evidence</a>
</p>

## What it is

An AI agent rents a resource through MCP tools and PAYG runs the whole lifecycle:

```
reserve ──► pay ──► activate ──► use ──► release
   │                                       ▲
   └──── hold expires, nothing paid ───────┘
```

- **Reservation-bound payments:** the agent pays (x402) only against a hold it owns, within the owner's spending policy. A losing agent sees "occupied" before any payment is requested.
- **Composite rentals:** a provider can sell a package built by renting from other providers, including other packages. Each layer holds, pays and releases on its own.
- **Checkable state:** every step is held, paid, active, released or expired. Anything unconfirmed shows as UNKNOWN, STALE or PARTIAL, never ACTIVE.

Hackathon prototype, not a production service. Long form: [docs/overview.md](docs/overview.md).

## What's real vs MOCK

| | Settlement |
|---|---|
| One single-provider rental, 2026-12-26: 0.05 TestNet USDC, tx [`5EZLVJU5…7LWQ`](https://lora.algokit.io/testnet/transaction/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ) ([evidence](docs/operations/evidence/e1/README.md)) | **Algorand TestNet** (the only one) |
| [Public dashboard](https://payg.egpivo.dev/dashboard) (read-only, built-in demo renter, not connected to any agent) | MOCK |
| Six-provider media campaign, recursive packages, failure recovery | MOCK |
| Refunds: recorded as owed (*REFUND_DUE*), never paid | MOCK |
| Demo video's agent session (real Claude Code, local PAYG runtime) | MOCK |
| MainNet | Nothing has run on MainNet |
| Solana | Planned, not started |

Details and limitations: [overview § Evidence](docs/overview.md#5-evidence-and-verification) · [§ Limitations](docs/overview.md#9-current-limitations).

## x402 endpoint

- `POST /rentals/:rentalId/activate` on each provider ([`apps/rental-server/src/app.ts`](apps/rental-server/src/app.ts))
- No payment → HTTP 402 with a `PAYMENT-REQUIRED` header for the exact quote.
- `PAYMENT-SIGNATURE` → settled through the x402 facilitator ([`payments.ts`](apps/rental-server/src/payments.ts)); the rental becomes ACTIVE.

## Quick start

Node ≥ 22.13.

```sh
npm ci                                              # install
npm run typecheck && npm run lint && npm test       # check
npm run payg:up                                     # run locally, MOCK settlement
```

Then add the `payg-rentals` plugin to Claude Code or Codex ([guide](docs/integrations/README.md)) and ask "What can I rent?". More: [local runtime](docs/development/local-runtime.md).

## Repo layout

```
packages/rental-domain    rental rules: holds, access windows, splits
apps/rental-server        provider API with x402 payments
apps/composite-provider   packages built from other rentals
apps/rental-mcp           agent runtime, MCP server, dashboard
apps/device-sim           simulated device
apps/cloudflare           public read-only site (payg.egpivo.dev)
apps/e2e                  demos and end-to-end runs
docs/                     architecture, evidence, submission
```

## Docs

[Overview](docs/overview.md) · [Evidence index](docs/demo/EVIDENCE.md) · [Architecture](docs/architecture/system-architecture.md) · [Payment authorization](docs/architecture/payment-authorization.md) · [Decisions](docs/decisions/product-architecture-decisions.md) · [Integrations](docs/integrations/README.md) · [Submission](docs/submission/README.md) · [Roadmap](docs/product/implementation-roadmap.md)

## License

[MIT](LICENSE)
