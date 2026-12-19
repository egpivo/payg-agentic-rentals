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

## Development (Phase 1: provider side)
Requires Node ≥ 22.13 (uses the built-in `node:sqlite`).
```
npm install
npm run typecheck && npm run lint && npm run build && npm test
```
Run locally (TestNet configuration; no secrets in the repo):
```
PROVIDER_ADDRESS=<provider TestNet address> INTROSPECT_SECRET=<≥16 chars> npm run start:server   # :8402
INTROSPECT_SECRET=<same> npm run start:device                                                     # :8403
```
- `packages/rental-domain` — entities and pure rules.
- `apps/rental-server` — HTTP API, SQLite, manual x402 facilitator settlement, reconciler.
- `apps/device-sim` — simulated `dev-scope-01`; live introspection on every operation.

### Agent-side MCP (Task 005.2: foundation, no payments)
`apps/rental-mcp` is a local stdio MCP server with `list_resources`, `get_resource`, `get_rental` and, only when enabled, `reserve_resource`. It does no signing and makes no payments.
```
PAYG_PROVIDER_URL=http://127.0.0.1:8402 npm run start:mcp                    # read-only (default)
PAYG_PROVIDER_URL=… PAYG_MCP_CAPABILITY=reserve PAYG_PAYER_ADDRESS=<TestNet address> npm run start:mcp
```
| Variable | Default | Meaning |
|---|---|---|
| `PAYG_PROVIDER_URL` | (required) | provider base URL; `https` required unless loopback |
| `PAYG_MCP_CAPABILITY` | `readonly` | `reserve` enables `reserve_resource` |
| `PAYG_PAYER_ADDRESS` | — | declared payer, required for `reserve` |
| `PAYG_RENTAL_HOME` | `~/.payg-rental` | secrets directory (0700; `secrets.json` 0600) |
| `PAYG_HTTP_TIMEOUT_MS` | `10000` | per-request timeout |
| `PAYG_RECOVER_ON_START` | `true` | resend pending reservations at startup |

Automated tests use a mock facilitator, a mock chain and a local mock algod; they send no transactions. CI (`.github/workflows/ci.yml`) runs `npm ci`, typecheck, lint, build, tests, `npm audit --audit-level=high` and `git diff --check`.

Known limitations (Phase 1):
- Only exclusive resources are in the demo catalog. Non-exclusive resources never block each other, but there is no capacity limit for them.
- The concurrency and restart tests run two service instances in one process sharing one SQLite file; they do not start separate OS processes.
- While a renewal payment is unresolved past the old expiry, the resource stays occupied but the device is denied access until the renewal is confirmed.
- Absence of a transaction is judged from a single indexer response (`/v2/transactions?txid=` with its own `current-round`), so a lagging backend cannot make a confirmed payment look absent. The network identity check (genesis hash) is still a separate request; an indexer behind a load balancer could answer it from a different backend. The check reduces, but cannot exclude, that risk.
- No multi-process test: real child-process concurrency and restart tests are deferred.
- MCP secrets file: permission-restricted, not encrypted. Linux and macOS only. One secrets home per provider (`PAYG_RENTAL_HOME`).
- **Stale MCP lock:** if a rental MCP crashes while holding the store lock, every MCP using that home fails with `SECRETS_LOCK_STALE`, and there is no automatic takeover. Recovery: make sure no rental MCP is running (`ps aux | grep rental-mcp`), then delete `<PAYG_RENTAL_HOME>/secrets.lock`.
- Activation waits a few seconds for chain confirmation; a slow indexer turns a paid request into 202 and the reconciler completes it.

## Status
- Architecture approved (Tasks 003–003.2). Phase 0 verified x402 on TestNet (`docs/research/phase0-results.md`).
- Phase 1 (provider-side rental server): implemented and merged into `main` (PR #1).
- Task 005.1: client-generated renterKey, so a reservation can be recovered after a lost response.
- Task 005.3: payment authorization and signing foundation (mocks only; no production signer, no payment tool) — `docs/architecture/payment-authorization.md`.
- Phase 2 (agent-side MCP): Task 005.2 foundation (read tools + recoverable reservation) in review; activation, renewal, release, device operation and payment signing are not implemented yet.
