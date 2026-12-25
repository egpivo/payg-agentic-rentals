# Local runtime and developer reference

Moved from the top-level README (Task 012). Content unchanged except headings; it predates Task 011.1A, so the MCP tool list below is incomplete. The current 11 tools are listed in [Use PAYG from your AI agent](../integrations/README.md). MOCK only: no TestNet, MainNet or live settlement.

## Development
Requires Node ≥ 22.13 (uses the built-in `node:sqlite`).
```
npm install
npm run typecheck && npm run lint && npm run build && npm test
```
Run locally (mock payments, loopback only; Task 010.1). No secrets in the repo, no TestNet:
```
MOCK_FACILITATOR_PORT=8410 npm run start:mock-facilitator                                         # 127.0.0.1:8410
PROVIDER_ADDRESS=<any valid Algorand address> INTROSPECT_SECRET=<≥16 chars> \
  FACILITATOR_URL=http://127.0.0.1:8410 ALGOD_URL=http://127.0.0.1:8410 INDEXER_URL=http://127.0.0.1:8410 \
  npm run start:server                                                                            # :8402
INTROSPECT_SECRET=<same> npm run start:device                                                     # :8403
```
`FACILITATOR_URL`, `ALGOD_URL` and `INDEXER_URL` are required and must be loopback URLs; there is no live default. `PROVIDER_LIVE_SETTLEMENT` is refused (`LIVE_MODE_NOT_AUTHORIZED`) until Gate E1. rental-server, device-sim and the composite listen on `127.0.0.1` (`BIND_HOST` may name another loopback address; anything else, such as `0.0.0.0`, is refused with `BIND_HOST_NOT_LOOPBACK`).
- `packages/rental-domain` — entities and pure rules.
- `apps/rental-server` — HTTP API, SQLite, manual x402 facilitator settlement, reconciler.
- `apps/device-sim` — simulated `dev-scope-01`; live introspection on every operation.

Local recursive E2E (Task 010.2, Gate D2; mock payments, 127.0.0.1 only): `npm run demo:up` starts the mock facilitator, four primitive providers, Composite B and Composite A as separate processes. `npm run demo:e2e` runs the real MCP binary as the customer through the storyline and three fault drills, and writes a transcript to `docs/demo/`. See [ror-demo.md §C](docs/operations/ror-demo.md).

### Agent-side MCP (Task 010.1: mock payment runtime)
`apps/rental-mcp` is a local stdio MCP server. Read tools: `list_resources`, `get_resource`, `get_rental`. With `PAYG_MCP_CAPABILITY=reserve` it also offers `reserve_resource`, `activate_rental`, `operate_device` and `release_rental`. `PAYG_PAYMENT_MODE` is required: `mock` is the only runnable mode, and `live` is refused until Gate E1.
```
PAYG_PAYMENT_MODE=mock PAYG_PROVIDER_URL=http://127.0.0.1:8402 npm run start:mcp                 # read-only
PAYG_PAYMENT_MODE=mock PAYG_PROVIDER_URL=http://127.0.0.1:8402 PAYG_DEVICE_URL=http://127.0.0.1:8403 \
  PAYG_MCP_CAPABILITY=reserve PAYG_MCP_HOME=$HOME/.payg-mcp-mock npm run start:mcp                # full lifecycle, mock payments
PAYG_MCP_HOME=$HOME/.payg-mcp-mock PAYG_PROVIDER_URL=http://127.0.0.1:8402 npm run mcp:journal   # inspect recorded payments
```
Payments need an owner-written spending policy at `$PAYG_MCP_HOME/policy.json` (mode 0600, directory 0700). Without it, every payment is denied, and `activate_rental` says why (`details.policyViolations: ["POLICY_MISSING"]`). `npm run demo:up` creates a customer home with a DEMO/MOCK policy and prints it as `PAYG_MCP_HOME`. See `docs/architecture/payment-authorization.md` §4 and §6h.

**MOCK means simulated.** Every MCP tool result carries `"mode": "MOCK"`. In MOCK mode a payment's evidence is a mock settlement record (`evidenceSource: "mock"`, `explorerUrl: null`, `confirmedRound: null`, `mock: {settlementId, signing: "simulated", confirmation}`), never an explorer link or on-chain proof. TESTNET and MAINNET are reserved and refused until Gate E1 (§6h.1).

| Variable | Default | Meaning |
|---|---|---|
| `PAYG_PAYMENT_MODE` | (required) | `mock`; `live` without the Gate E1 ack (`PAYG_LIVE_ACK`) → exit 4 `LIVE_MODE_NOT_AUTHORIZED` (live mode is not covered by this guide; see `docs/operations/testnet-live-procedure.md`); missing/invalid → exit 2 |
| `PAYG_PROVIDER_URL` | (required) | provider base URL; must be loopback in mock mode |
| `PAYG_MCP_CAPABILITY` | `readonly` | `reserve` enables reservation and the lifecycle tools |
| `PAYG_DEVICE_URL` | — | device endpoint, required for `reserve`, loopback |
| `PAYG_MCP_HOME` | `PAYG_RENTAL_HOME`, else `~/.payg-rental` | secrets, payment journal and policy (0700; files 0600) |
| `PAYG_HTTP_TIMEOUT_MS` | `10000` | per-request timeout |
| `PAYG_RECOVER_ON_START` | `true` | resend pending reservations and recover open payments at startup (never re-signs) |

In mock mode the payer is an ephemeral in-memory key created per process, so `PAYG_PAYER_ADDRESS` is refused. Only loopback connections are possible: a process-wide guard refuses every other destination.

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
