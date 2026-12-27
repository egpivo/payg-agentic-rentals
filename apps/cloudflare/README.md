# apps/cloudflare: PAYG on Cloudflare Workers (Task 015, CF-2 and CF-3)

Status: **CF-3, local Miniflare only. MOCK only.** No deploy, no `wrangler login`/`deploy`, no
Cloudflare account, no remote bindings. Design: `docs/product/task-015-cloudflare-design.md` (§1.6,
§2, §5.2 CF-2/CF-3). CF-0 evidence: `spikes/cf0/REPORT.md`.

The Node + stdio runtime is still the reference runtime (D-14). This directory adds Workers scripts
for the provider side of the topology: primitives (CF-2) and recursive composites (CF-3). It does
not change how the Node runtime behaves.

## Scripts (D-4(b): one script per role)

| Script | Source | DO class (name) | Bindings |
|---|---|---|---|
| `payg-router` | `src/router-worker.ts` | none | `PROVIDER`, `COMPOSITE`, `DEVICE` (fetch) |
| `payg-provider` | `src/provider-worker.ts` | `ProviderDO` (`<tenant>/<providerId>`) | `FACILITATOR` (RPC), `INTROSPECT_MASTER` (secret) |
| `payg-composite` (CF-3) | `src/composite-worker.ts` | `CompositeDO` (`<tenant>/<compositeId>`) | `ROUTER` (fetch), `FACILITATOR` (RPC), `COMPOSITE_SEAL_SECRET` (secret) |
| `payg-device` | `src/device-worker.ts` | `DeviceDO` (`<tenant>/<providerId>`) | `PROVIDER_INTERNAL` (RPC entrypoint `ProviderInternal`), `INTROSPECT_MASTER` |
| `payg-mock-facilitator` | `src/mock-facilitator-worker.ts` | `MockFacilitatorDO` (`<tenant>`) | none |

None of the scripts has a route. The layout is one table, `ROLES` in `src/miniflare-options.ts`.
The Miniflare tests run it, and the local wrangler files in `wrangler/*.toml` are generated from it
(`node --import tsx apps/cloudflare/src/generate.ts --write`; a test checks that they match). The
bundles come from `src/build.ts` (esbuild, as in CF-0).

- **Storage:** `src/do-sql-port.ts` implements the CF-1 `SqlPort` on DO SQLite. `changes` comes
  from `SELECT changes()`, transactions use `transactionSync` (nested calls nest as savepoints), and
  the schema version lives in `_schema`. `CompositeDO` keeps two stores in its one database: the
  customer-facing provider schema and the orchestration store. Only the version table name was
  shared, so the orchestration port uses `_schema_orchestration`.
- **Protocol (D-5(a)):** the rental protocol is HTTP through the router. Composites call their
  components through the router as well, so a composite cannot tell a primitive from another
  composite. Introspection, the device status read and the facilitator calls (verify, settle,
  chain lookup, mock suggested params) are RPC. `/internal/*` is never served over HTTP.
- **Identity (§2.4):** `src/identity.ts` holds the tenant formula, the canonical URLs
  `https://payg.internal/t/<tenant>/{p|d}/<id>`, the DO names and `tenantConfinedFetch`. Every
  composite fetch goes through its own tenant's `tenantConfinedFetch`.
- **Topology:** primitives come from `config/providers/*.example.json`. The D2 composites come from
  `config/composites/*.example.json` through the generated, URL-free `src/bundled-composites.json`.
  Component URLs are mapped to instance ids, so the bundles carry no loopback URL (§2.4 item 2).
- **Guard (§2.2):** `src/fetch-guard.ts` makes every URL fetch fail at module load
  (`NETWORK_REFUSED`). It also refuses settlement URLs (`SETTLEMENT_URL_NOT_ALLOWED`) and
  live/TestNet settings (`LIVE_MODE_NOT_AUTHORIZED`).
- **Secrets (§2.2, §2.3):** each provider instance's introspection secret is
  HKDF(`INTROSPECT_MASTER`, `<tenant>/<providerId>`). The composite role has one secret,
  `COMPOSITE_SEAL_SECRET`, shared by every tenant's composites. Each instance derives its own
  AES-256-GCM sealing key from it with its DO name. The tests generate random secrets on every run.
  Nothing is committed, and `.dev.vars` is git-ignored.
- **Composite MOCK payer:** a never-funded key, persisted sealed in the `CompositeDO` (as on Node).
  The suggested params come from the mock facilitator over RPC, not from an algod URL
  (`src/component-payer.ts`).
- **Alarms (§1.6, `src/alarms.ts`):** each DO has one multiplexed alarm. It holds the reconciler
  deadline (only while there is pending work, every `RECONCILE_INTERVAL_MS`, default 5 s) and the
  idle deadline (`last_activity_at` + `IDLE_TTL_MS`, default 7 days, D-13(a)). When the idle
  deadline passes with no pending work, the DO deletes its own storage (`deleteAll()`). A DO with
  pending work is never deleted. `ProviderDO`, `CompositeDO` and `MockFacilitatorDO` have alarms.
  `DeviceDO` has no durable state.
- **Catalogue discovery (§2.1):** a composite makes one bounded attempt on first use. It never runs
  under `blockConcurrencyWhile` and never loops on a sleep. If the attempt fails, the composite uses
  its last verified `catalog_snapshot`. Without a snapshot it answers a retryable 503
  `CATALOG_UNAVAILABLE` and retries from its alarm.

Not here (later phases): `RenterDO`, remote MCP, OAuth, the persistent renter MOCK key and the D-2
condition tests are CF-4. The dashboard is CF-5. Deploying is CF-6, which is not authorized.

## Tests (`node:test` + Miniflare, D-9(a))

`npm test` runs these with the rest of the suite.

CF-2:

- `cf2-sql-port-parity`, `cf2-provider-lifecycle`, `cf2-isolation`, `cf2-bundle-scan` and
  `cf2-identity` (see the CF-2 PR).

CF-3:

- `cf3-d2-topology.test.ts`: the D2 storyline on Workers. A customer reserves `campaign-01` at
  Composite A. One payment makes all six levels ACTIVE. Operations reach the leaf devices, and
  unknown operations are refused. There are six payments, each with exactly one settlement. Release
  cascades with evidence. Drill A, the lost activation response, is also covered.
- `cf3-drills.test.ts`: drill C (component unavailable, then restored), a crash/restart drill (every
  DO of the tree is reset while HELD and while ACTIVE), bounded catalogue discovery, and
  cross-tenant isolation with composites.
- `cf3-alarms.test.ts`: reconcile only while work is pending, and idle deletion only without pending
  work, for a provider, a composite and the tenant ledger.
- `cf3-isolation.test.ts`: router rules for composites, `/internal/*` refused, composite egress
  refused, MOCK-only refusals, and a missing or short `COMPOSITE_SEAL_SECRET` refused.
- `cf3-bundle-scan.test.ts`: the composite bundle has no payment core, and no test-only debug code
  is in any normal bundle. Each role bundle carries only its own DO class.
- `cf3-units.test.ts` and `cf3-wrangler-config.test.ts`: the topology mapping, the composite keys,
  the second-port version table, and that the generated files are up to date.

Test-only code is compiled only into the Miniflare test build (`__PAYG_TEST_BUILD__`). That covers
`dumpTables()`, the alarm state, `ctx.abort()` resets, the provider "down" switch, the settle hold
and the composite fetch probe. `test/fixtures/*harness-worker.ts` are test-only Workers that stand in
for the CF-4 callers.

## Local wrangler (manual, optional)

`wrangler` is not a dependency of this repo. The files in `wrangler/` are for `wrangler dev --local`
only (`WRANGLER_SEND_METRICS=false`). They carry no account and no routes, and they set
`workers_dev = false`. Secrets go in a git-ignored `.dev.vars`. Never run `wrangler deploy`,
`publish` or `login`.
