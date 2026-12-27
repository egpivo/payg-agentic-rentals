# apps/cloudflare: PAYG on Cloudflare Workers (Task 015, CF-2 to CF-5)

Status: **CF-5, local Miniflare only. MOCK only.** No deploy, no `wrangler login`/`deploy`, no
Cloudflare account, no remote bindings. Design: `docs/product/task-015-cloudflare-design.md` (§1.6,
§2, §3, §5.2 CF-2 to CF-5). CF-0 evidence: `spikes/cf0/REPORT.md`.

The Node + stdio runtime is still the reference runtime (D-14). This directory adds Workers scripts
for the provider side of the topology: primitives (CF-2) and recursive composites (CF-3), and the
remote MCP server for renters (CF-4) and the read-only dashboard (CF-5). It does not change how the
Node runtime behaves.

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

## Remote MCP (CF-4)

Built separately from the role scripts (`buildMcpWorkers`, `wrangler/mcp/`), because it is the only
bundle that carries the payment core:

- `payg-mcp` (`src/mcp/mcp-worker.ts`): Streamable HTTP MCP at `/mcp` behind
  `@cloudflare/workers-oauth-provider` (OAuth 2.1 + PKCE, dynamic client registration, protected
  resource metadata). Scopes `rentals:read` and `rentals:reserve`; the consent page records a profile
  (`demo` or `readonly`). `POST /mcp/reset` destroys the caller's renter (D-2 condition 2(d)).
  - `McpSessionDO`: MCP transport session only (session id, renter, capability). No payment code.
  - `RenterDO` (one per `<tenant>/<profile>`): the tool layer and the MOCK payment runtime, built
    once per instance: the unchanged payment core, a persistent MOCK key sealed with a per-renter
    HKDF key from `RENTER_SEAL_SECRET`, the journal and evidence in DO SQLite (`do-protected-file.ts`),
    a fixed policy for Composite A, and outbound only via the router (`tenantConfinedFetch`).
- `payg-stub-idp` (`src/mcp/stub-idp-worker.ts`): a local-only upstream identity provider with fixed
  users, for tests. Never deployed.

At bundle time `payments/index.ts` is replaced by `src/mcp/payments-mock.ts` and `payments/keystore.ts`
by `src/mcp/keystore-constants.ts` (CF-0 F-2), so no keystore, unlock or live code is in the bundle.

## Dashboard (CF-5, D-10(a))

Built separately as well (`buildDashboardWorker`, `wrangler/dashboard/`); it holds no DO, no payment
module and no storage binding:

- `payg-dashboard` (`src/dashboard/dashboard-worker.ts`): the Workers port of the Node dashboard
  (`apps/rental-mcp/src/dashboard/server.ts`). The unchanged files of
  `apps/rental-mcp/src/dashboard/public/` are Workers Static Assets, served only through the Worker
  (`run_worker_first`, fixed allow-list). Same GET-only `/api` routes, envelopes and security headers;
  HEAD and every other method 405; the Host must be `DASHBOARD_ORIGIN`; a cross-origin `Origin` is 403.
- Sign-in: `GET /login` starts authorization code + PKCE (S256) against payg-mcp's authorization
  server as its first-party client, scope `dashboard:read`. payg-mcp shows a dashboard consent page
  (no profile choice). `GET /callback` checks the signed login cookie (state, verifier); payg-mcp
  redeems the code in-process over the `MCP` binding (`src/mcp/dashboard-api.ts`, entrypoint
  `DashboardApi`), revokes the grant at once and returns only the tenant. The token never reaches
  payg-dashboard or the browser.
- Session (`src/dashboard/session.ts`): a signed, `HttpOnly`, `Secure`, `SameSite=Strict`
  `__Host-payg_session` cookie with the tenant, the selected profile and the expiry (1 h). MAC keys
  are HKDF'd from the `DASHBOARD_SESSION_SECRET` Worker secret. The profile defaults to `demo`; with
  both renter identities the page gets a profile switcher (`GET /profile?p=...`, same expiry).
- Reads: `DashboardApi.read` -> `RenterDO.dashboardRead`, the same `RentalReader` as the MCP read
  tools, redacted there. Read only: it never creates a renter (`RENTER_NOT_FOUND`), never calls the
  coordinator, never runs recovery and is not activity for the idle alarm.
- `dashboard:read` is granted only to the dashboard client, never with a rental scope, and is not
  advertised in the server metadata (RFC 8414 §2).

## Staging deploy config (CF-6W)

`src/staging/` prepares the MOCK-only staging deployment; nothing is deployed from the repo. Owner runbook,
HTTP surface and open questions: `docs/operations/cf6w-workers-deploy.md`.

- `payg-staging` (`src/staging/staging-worker.ts`): ONE script with ProviderDO, CompositeDO, DeviceDO and
  MockFacilitatorDO and the CF-2/CF-3 role entrypoints (re-exported), bound to each other by self service
  bindings, plus a read-only front behind Cloudflare Access: the dashboard files, `/api/*` answering
  `RENTER_NOT_FOUND` (no payg-mcp, no OAuth, no RenterDO in this deployment), `/healthz`, GET only, every
  MCP/OAuth path 404.
- `wrangler/staging/wrangler.jsonc`: the deploy config, generated from `src/staging/staging-layout.ts`
  (MOCK vars only, no account, no secret value, `workers_dev = false`, one custom domain `payg.egpivo.dev`).
- `npm run payg:cf-preflight` (`src/staging/preflight.ts`): fail-closed check of the config, the shell
  environment and the built bundle (`dist/staging/`) for any live signer, settlement, network, payment or
  remote MCP capability. `npm run payg:cf-smoke`: `test/cf6w-staging.test.ts` in Miniflare.

Deploying is done only by the owner, following the runbook.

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

CF-4:

- `cf4-remote-mcp.test.ts`: OAuth discovery, registration, PKCE, consent with the stub IdP, scopes
  and profiles, session handling, and the full MOCK lifecycle through remote MCP.
- `cf4-renter-identity.test.ts`: the payer survives eviction (and an ephemeral key would not),
  `RECOVERING` until recovery, drill B and drill A through MCP.
- `cf4-d2-conditions.test.ts`: every D-2 condition (§3.6): MOCK-only refusals, key sealing and
  destruction on reset and idle deletion, redaction, one coordinator per renter.
- `cf4-bundle-scan.test.ts` and `cf4-units.test.ts`: what the payg-mcp bundle may contain, the sealed
  key, the bundle-time substitutes, scopes, and the `wrangler/mcp` files.

CF-5:

- `cf5-dashboard-check.test.ts` (exit criterion): the port of `apps/e2e/src/dashboard-check.ts`, Gates
  D1–D7, with a headless Chromium against payg-dashboard in Miniflare (differences listed in
  `test/fixtures/cf5-dashboard-check.ts`). Needs Playwright's Chromium, as in CI.
- `cf5-dashboard-session.test.ts`: sign-in, PKCE, cookie attributes, forged/tampered/expired cookies,
  replay, a stolen code, tenant and profile isolation, the GET-only and Host/Origin rules, static
  files, the profile switcher, MOCK-only refusals.
- `cf5-units.test.ts`: cookie helpers, the `wrangler/dashboard` file and the payg-dashboard bundle scan.

Test-only code is compiled only into the Miniflare test build (`__PAYG_TEST_BUILD__`). That covers
`dumpTables()`, the alarm state, `ctx.abort()` resets, the provider "down" switch, the settle and sign
holds, and the composite fetch probe. `test/fixtures/*harness-worker.ts` are test-only Workers that stand in
for external callers (MCP client, browser). CF-4 adds the ephemeral-key negative control and the
renter debug RPC.

## Local wrangler (manual, optional)

`wrangler` is not a dependency of this repo. The files in `wrangler/` are for `wrangler dev --local`
only (`WRANGLER_SEND_METRICS=false`). They carry no account and no routes, and they set
`workers_dev = false`. Secrets go in a git-ignored `.dev.vars`. Never run `wrangler deploy`,
`publish` or `login`.
