# Rentals of Rentals demo (depth two, MOCK payments)

> **All payments in this demo are MOCK.** No TestNet transaction, wallet, funding or secret is involved. The composite entry point (`apps/composite-provider/src/main.ts`) refuses non-loopback `FACILITATOR_URL`, `ALGOD_URL` and `INDEXER_URL`.

Hierarchy, defined by configuration only:

```
media-campaign  (composite, config/composites/media-campaign.example.json)
├─ event → event-production  (composite, config/composites/event-production.example.json)
│          ├─ venue       (primitive, config/providers/venue.example.json)
│          ├─ av          (primitive, config/providers/av.example.json)
│          └─ livestream  (primitive, config/providers/livestream.example.json)
└─ ads   → ads  (primitive, config/providers/ads.example.json)
```

Both composites run the same `apps/composite-provider` code.

## A. One-command demo (recommended)

```sh
npm ci
node --no-warnings=ExperimentalWarning --import tsx --test apps/composite-provider/test/gate-c4.test.ts
```

This starts four primitive providers with device simulators and two composite providers as real loopback HTTP servers, each with its own SQLite DB, against a mock facilitator, mock chain and mock algod. It then runs the Gate C4 scenarios: lifecycle, cycle and depth limits, leaf loss, crash recovery at each level, and refused reservation. Everything runs on a fake clock and finishes in a few seconds.

## B. Multi-process layout

This requires a loopback mock facilitator, algod and indexer at `FACILITATOR_URL`, `ALGOD_URL` and `INDEXER_URL`. Since Task 010.1 the repository has one: `MOCK_FACILITATOR_PORT=8410 npm run start:mock-facilitator` serves all three on 127.0.0.1.

```sh
export FACILITATOR_URL=http://127.0.0.1:<mock> ALGOD_URL=http://127.0.0.1:<mock> INDEXER_URL=http://127.0.0.1:<mock>
export VENUE_PROVIDER_INTROSPECT_SECRET=... AV_PROVIDER_INTROSPECT_SECRET=... LIVESTREAM_PROVIDER_INTROSPECT_SECRET=... ADS_PROVIDER_INTROSPECT_SECRET=...
export EVENT_PRODUCTION_INTROSPECT_SECRET=... MEDIA_CAMPAIGN_INTROSPECT_SECRET=...   # local, ≥16 chars
mkdir -p data
# 1. primitives (conflict check runs first; each server and device-sim is its own OS process)
npm run providers:up -- config/providers/venue.example.json config/providers/av.example.json \
  config/providers/livestream.example.json config/providers/ads.example.json
# 2. inner composite (retries discovery until the primitives answer)
COMPOSITE_CONFIG=config/composites/event-production.example.json npm run start:composite
# 3. outer composite (discovers event-production as an ordinary component)
COMPOSITE_CONFIG=config/composites/media-campaign.example.json npm run start:composite
```

Use a separate shell for each step, and start the inner composite before the outer. Check the exact `introspectSecretEnv` names in each config file.

The customer then uses the ordinary protocol against `http://127.0.0.1:8462`:
1. `GET /resources/campaign-01` (`kind: "composite"`, `depth: 2`).
2. `POST /rentals`, then `POST /rentals/:id/activate` (402) and a signed mock payment.
3. `POST /device/campaign-01/operations` with `{"operation":"event/venue/unlock"}`.
4. `POST /rentals/:id/release`.

## C. Task 010.2 (Gate D2): one-command topology and the scripted customer

```sh
npm ci
npm run demo:up      # starts everything, prints one {"event":"demo.ready",...} line; Ctrl-C stops it
npm run demo:e2e     # full run: topology, storyline, three fault drills, transcript → docs/demo/d2-run-<n>.json
```

Task 011.0: the `demo.ready` line carries `"mode": "MOCK"` and a `customer` block with `PAYG_PAYMENT_MODE`, `PAYG_PROVIDER_URL`, `PAYG_DEVICE_URL`, `PAYG_MCP_CAPABILITY` and `PAYG_MCP_HOME`. That home already holds a **DEMO/MOCK** `policy.json` (0600, labelled by `DEMO_POLICY.txt`; limits from `config/demo/d2-topology.json`) that allows simulated payments to Composite A only. Starting `npm run start:mcp` with exactly those values works end to end (`apps/e2e/test/d2-e2e.test.ts`). The home is inside the run directory and is removed on shutdown unless `DEMO_KEEP_DIR=1`.

Evidence in this demo is MOCK evidence (`docs/architecture/payment-authorization.md` §6h.1): every tool result and transcript carries `"mode": "MOCK"`; `get_rental` shows `evidenceSource: "mock"`, `explorerUrl: null`, `confirmedRound: null`. `apps/e2e/test/d2-artifacts.test.ts` fails if a committed artifact contains an explorer link or `evidenceSource: "chain"`.

`demo:up` starts these as separate OS processes, all on `127.0.0.1` with free ports:

| Role | Process | Config |
|---|---|---|
| mock facilitator + mock algod/indexer | `apps/rental-mcp/src/runtime/mock-facilitator-main.ts` | — |
| venue, av, livestream, ads primitives (rental-server + device-sim each) | `providers:up` (`apps/rental-server/src/launch-providers.ts`) | `config/providers/*.example.json` |
| Composite B `event-production` (venue + av + livestream) | `apps/composite-provider/src/main.ts` | `config/composites/event-production.example.json` |
| Composite A `media-campaign` (B + ads) | `apps/composite-provider/src/main.ts` | `config/composites/media-campaign.example.json` |

`config/demo/d2-topology.json` lists these files, the customer resource and operations, the customer spending policy and the reconcile interval. Per run the launcher copies each example config into a private temp directory, changing only the ports, DB paths and component URLs. Each process gets its own random introspection secret in its environment, never in argv. The `ads` primitive runs because Composite A's example config rents it. Every business field (resources, prices, payTo, roles, operations) comes from the example configs unchanged. `DEMO_KEEP_DIR=1` keeps the run directory (DBs, logs, `network-guard.jsonl`) after shutdown. Otherwise SIGINT or SIGTERM stops every child and removes the directory.

Every process is started with `NODE_OPTIONS=--import apps/e2e/src/loopback-guard.mjs`. It refuses any non-loopback TCP connect before a socket opens and records each attempt in `<run>/network-guard.jsonl`. The expected record is `guard.installed` per process and zero `network.refused`.

`demo:e2e` (same code as the CI test `apps/e2e/test/d2-e2e.test.ts`):
1. **Topology checks.** Each role runs as a separate pid with separate DBs and payTo, and every listener is `127.0.0.1` (checked with `lsof`, or `ss` where lsof is missing).
2. **Storyline.** The customer is the real MCP binary in mock mode, connected only to Composite A and driven by the MCP SDK client over stdio. It calls `list_resources`, `get_resource`, `reserve_resource`, then `activate_rental` (one customer payment; A buys B and ads, and B buys venue, av and livestream). Next comes `operate_device` with `event/venue/unlock`, `event/av/power_on`, `event/livestream/start_stream` and `ads/publish`, each checked against the leaf device-sim log. Last is `release_rental`, which cascades A → B → primitives.
3. **Drill A, lost activation response** (plus a direct variant with no relay, described below). A loopback relay in front of A drops the paid activation response after A answered 200, when the whole tree is ACTIVE. `activate_rental` then recovers the token by rotation with the same payment and no new signature. The old token is rejected (403), and the rental can be operated and released.
4. **Drill B, MCP SIGKILL after signing.** `POST /_mock/hold-next-settle` parks the customer settle. The MCP is killed while its payment is signed but not settled, and restarted on the same `PAYG_MCP_HOME`. The signed bytes are identical (sha256), and the paymentId, txId, 1 signature and 1 settlement are unchanged. Token recovery and device operation work after the restart.
5. **Drill C, component unavailable.** After every hold is taken, the livestream rental-server is SIGKILLed while the customer settle is parked. The customer is never told ACTIVE. A records `customer_refund_owed` and goes to `REFUND_DUE`, and the dead leaf's release stays a durable obligation. After the provider is restored, every pending release closes with evidence. The refund stays owed because `ManualRefundSettlement` provides no refund transaction, and REFUNDED is never reported without one.
6. Network report (zero non-loopback attempts in every process), then teardown with no process and no temp directory left.

Review hardening (PR #19 owner review):
- **Secret isolation.** `providers:up` no longer passes its whole environment to its children. Each child gets only the common non-secret settings plus its own secret variable. The settings are PATH, HOME, TMPDIR, LANG, TZ, NODE_OPTIONS, FACILITATOR_URL, ALGOD_URL, INDEXER_URL, RECONCILE_INTERVAL_MS, BIND_HOST, PROVIDER_LIVE_SETTLEMENT and the guard variables. The composites, the mock facilitator and the customer MCPs also get explicit environments. Each process's real environment is read from the OS: `/proc/<pid>/environ` on Linux, `ps eww` on macOS. The check asserts that no process holds another's secret; the topology gate also enforces it.
- **Listening addresses.** These are read with `lsof`, else `ss`, else `/proc/net/tcp{,6}` mapped to the pid's socket inodes. If no method works, the check throws and the gate fails; it is never marked unverified.
- **Drill A, direct variant** (`drill-A-direct`). The customer MCP talks to A directly, with no relay. The customer settle is parked, the MCP is SIGKILLed, and the settle is released. A then activates the whole tree and answers into the closed connection. The restarted MCP recovers the token by rotation. A's stored token hash changes, so the old token is invalid. There is 1 signature and 1 payment, and the device operates. The relay variant is kept.
- **Unauthorized operations.** A request for an unknown role, or an operation the component does not offer, is refused. Neither A nor B records an `access.forwarded` for it, and no device logs it.

Accepted limitations (owner decision):
- In mock mode there is no refund backend. In drill C the customer refund stays owed (`REFUND_DUE`, `customer_refund_owed`) and is never reported REFUNDED without refund tx evidence.
- There are no per-event record snapshots. "Persisted before executed" is proven from the order of the append-only events (Task 011 will improve this).
- `agency_loss` is an estimate. For a signed component payment whose outcome is unknown (drill C: A→B, never claimed by B), the amount is an upper bound and is not reconciled on chain.

What to look at in a transcript: `gates`; `topology.listeners`; the `payments` steps (per payment: authorizations, signatures and settlements each 1, plus provider status `confirmed`, txId and `signedTxnSha256`); the `release.evidence` steps (per obligation: persisted event < executed event, evidence string, provider `ENDED` + release record); `drill-B ... recovered`; `drill-C ... refund_path` / `after_restore`; and `network guard.report`. Transcripts contain no tokens, renterKeys, signed bytes or secrets. Each run checks its transcript against its own secret values, and `apps/e2e/test/d2-artifacts.test.ts` scans `docs/demo/`.

## What to look for

- `component.held` → `customer.payment_claimed` → `component.paid` → `composite.active` in each composite's orchestration DB (`<dbPath>.orchestration`), at both levels.
- After release, every primitive rental is `ENDED`.
- `composite.refund.liability` on `GET /rentals/:id` is non-zero only when a refund is owed. It is never cleared without verified evidence.

## Changes and propagation between levels (PR #12 remediation)

- **Manifest vs. quote (C4-F1).** A price-only change at `event-production` is a *quote* change: `media-campaign` (fixed price) keeps accepting reservations; with a cost-plus composite (`markup`) a customer that named an earlier `quoteId` gets `409 QUOTE_CHANGED` with the new quote and re-authorizes; an expired quote gives `409 QUOTE_EXPIRED`. Quotes live `composition.quoteTtlSec` (default 60 s).
- **Manifest binding.** If `event-production` is restarted with a *materially* different configuration (other components, `resaleAllowed: false`, another hold window or payee), its manifestHash changes. New outer reservations are then refused with `409 MANIFEST_CHANGED` before any hold is taken. An outer rental that is already `HELD` fails before the inner composite is paid: the customer is refunded and every hold is released. An `ACTIVE` outer rental is denied on its next forward or reconcile (`403 MANIFEST_CHANGED`), with a refund owed and every component released. Restarting with the **same** configuration is harmless. To serve new reservations after an intentional change, restart the outer composite so that it re-discovers its components.
- **Polling latency.** Each composite reconciles every 5 s. A leaf lost under `event-production` is visible at the inner level within one interval and at `media-campaign` within one more, so about 10 s in the worst case. Forwards never wait for that: every operation re-observes first and fails closed.
- **What to look for:** `component.binding_rejected` (changed) or `component.binding_unverified` (could not check) in the orchestration DB; `composite.degraded` / `composite.degraded_manifest_changed`; `composite.components[].innerComposite` on the outer `GET /rentals/:id`.
- An inner refund (`REFUNDED` at `event-production`) never marks the outer customer refund as done. Each level needs its own verified refund evidence.
