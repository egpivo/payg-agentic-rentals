# Security review: public read-only demo of `payg-staging`

Scope: the Worker `payg-staging` (`apps/cloudflare/src/staging/`) at `https://payg.egpivo.dev`, MOCK only,
after this PR **and** the owner's Access Bypass for `/demo` ([runbook](../operations/cf6w-public-demo.md)).
Reviewed from the code paths (Worker routing in `staging-worker.ts`, the read model in `demo-seed.ts` and
`public-view.ts`, the env gate in `staging-env.ts`, the preflight in `preflight.ts`), not from the UI.
Tests: `apps/cloudflare/test/cf6w-public-demo.test.ts` (new) and `cf6w-staging.test.ts` (existing).

## 1. Layers, in request order

1. **Cloudflare Access** (edge). Owner-only application for the whole hostname (unchanged). New: one
   application for path `demo` with a **Bypass / Everyone** policy. Optional zone WAF rate-limit and
   non-GET block rules (runbook A-5).
2. **Worker env gate** (`assertStagingEnv`): MOCK staging only; any live, settlement URL, signer, remote MCP
   setting, missing secret, or `PAYG_PUBLIC_DEMO` without `PAYG_DEMO_DATA=1` → 503 on every path.
3. **Host check**: Host must be `payg.egpivo.dev` → else 403.
4. **Path split**: `/demo` and `/demo/*` → the public handler (never looks at Access headers). Anything else
   → the owner handler (requires the Access headers and an allow-listed e-mail → else 403).
5. **Public handler**: `PAYG_PUBLIC_DEMO=1` or 404 → GET only (405 otherwise, HEAD/OPTIONS included) →
   cross-origin `Origin` → 403 → per-isolate per-IP budget (429) → fixed allow-list → Cache API → one
   `DemoRenterDO.publicRead` (a SELECT of one stored row).

## 2. Endpoints and exposure

Legend: **Public** = reachable without login after the Bypass. **Owner** = Access (owner only) + the
Worker's Access-header check. "Mutates" = writes any Durable Object row, alarm, cache-independent state.

| Path | Methods | Exposure | Data source | Identifiers returned | Mutates | Notes |
|---|---|---|---|---|---|---|
| `/demo` | GET | Public | none | none | no | 308 → `/demo/` |
| `/demo/`, `/demo/index.html`, `/demo/app.js`, `/demo/present.js`, `/demo/app.css` | GET | Public | Static Assets (`ASSETS`) | none | no | the unchanged console files; `Cache-Control: public, max-age=300` |
| `/demo/api/rentals` (`category`, `limit` only) | GET | Public | stored public snapshot | aliases `demo-<step>-<n>` | no | no cursor; any other parameter 400; `max-age=30`, Cache API |
| `/demo/api/rentals/<alias>/composition` | GET | Public | stored public snapshot | alias | no | composition tree per the read-model disclosure rules, copied field by field, depth ≤ 4, width ≤ 16 |
| `/demo/api/rentals/<alias>/payments` | GET | Public | stored public snapshot | alias, `<alias>-payment`, `mock-tx-<n>` | no | `explorerUrl`/`confirmedRound` always null |
| `/demo/api/policy` | GET | Public | static (code) | none | no | fixed MOCK limits, `paymentsAllowed:false` |
| `/demo/*` anything else (incl. `/demo/mcp`, `/demo/healthz`, `/demo/api`, `/demo/t/…`, `/demo/admin`, `/demo/setup`, `/demo/debug`, `/demo/internal/…`, `…/activate`, `…/release`) | GET | Public (404) | none | none | no | `{"ok":false,"code":"NOT_FOUND"}` |
| `/demo*` | POST, PUT, PATCH, DELETE, HEAD, OPTIONS | Public (405) | none | none | no | `Allow: GET`; no CORS preflight answer |
| `/`, `/index.html`, `/app.js`, `/present.js`, `/app.css` | GET | Owner | Static Assets | none | no | unchanged |
| `/api/rentals`, `/api/rentals/:id/{composition,payments}`, `/api/policy` | GET | Owner | live: `DemoRenterDO.read` → providers via the router | real rental/request/payment/tx ids (owner only) | **yes** (lazy seeding; provider `last_activity_at`; owner reads publish the public snapshot ≤ 1/min) | unchanged except the publish |
| `/healthz` | GET | Owner | live catalogue reads (probe tenant) + facilitator | provider ids, counts | yes (probe tenant DOs' activity) | unchanged |
| `/mcp`, `/authorize`, `/token`, `/register`, `/.well-known/oauth-*`, `/login`, `/callback`, `/internal/*`, `/t/*`, anything else | any | Owner → 404 | none | none | no | Access answers first (302); the Worker 403 without Access headers, 404 with |
| any path, other Host | any | 403 | none | none | no | `FORBIDDEN_HOST` |
| Role entrypoints `Router`, `ProviderEntry`, `ProviderInternal`, `CompositeEntry`, `DeviceEntry`, `MockFacilitator` | — | **not HTTP-reachable** | — | — | — | service bindings of the script to itself only |
| Durable Objects `ProviderDO`, `CompositeDO`, `DeviceDO`, `MockFacilitatorDO`, `DemoRenterDO` | — | **not HTTP-reachable** | — | — | — | reached only through the bindings above; `DemoRenterDO` has two RPC methods (`read`, `publicRead`) and no fetch handler |

Payment, signing, provider admin and setup operations (reserve, activate/pay, release, cancel, token rotate,
device operations) exist only inside the provider/composite entrypoints and are driven only by the demo
renter's alarm. No public or owner HTTP path forwards to them.

## 3. Identifier and data review (public responses)

| Field | Before (owner view) | Public view |
|---|---|---|
| `rentalId` | provider rental id (`rnt_…`) | alias `demo-campaign-1`, `demo-released-1`, `demo-cancelled-1` |
| `requestId` / list cursor (idempotency key incl. a timestamp) | shown | **dropped**; no cursor |
| `paymentId` (`pay-<requestId>`) | shown | `<alias>-payment` |
| `txId` (mock settlement id), customer and provider rows | shown | `mock-tx-<n>`, consistent within the snapshot so rows still match |
| `explorerUrl`, `confirmedRound` | null in MOCK | forced null |
| refund `txId` | (composite refund view) | dropped; status/amount only |
| free-text `reason` | provider codes | only `UPPER_SNAKE` codes, else `REDACTED` |
| renterKey, access token, signed payment header, MOCK payer key, sealed state | never returned | never stored in the snapshot; tested absent |
| payer / payTo addresses | never returned by the dashboard reads | not copied (allow-list); tested absent |
| tenant ids, DO ids, provider URLs, filesystem paths, secrets, owner e-mail | not returned | tested absent in every public answer |
| `resourceId`, `providerId`, `manifestHash`, MOCK `amount`, `asaId`, `network`, timestamps, states | shown | shown (catalogue/public demo facts; see runbook open question 5) |

Method: `public-view.ts` copies through allow-lists only (never "everything but"), with format checks on
each value (ids by regex, amounts digits only, ISO timestamps, enums). The Miniflare test collects every
rental id, request id, payment id and txId from the owner view plus both secret values and the owner
e-mail, and asserts none appears in any public API answer; a unit test feeds crafted leaking input
(raw ids, payee address, token, explorer URL, filesystem path, e-mail) and asserts none survives.

## 4. Mutation

- `DemoRenterDO.publicRead` runs one `SELECT snapshot FROM demo_public WHERE id = 1` (none for `policy`).
  It does not call `load()` (which can delete an unreadable state row), `start()`, `setAlarm`, the router,
  a provider or the facilitator.
- Proof: the Miniflare test persists DO storage, dumps every table of every DO (database + WAL copy),
  sends all public requests (allowed, uncached variants, denied paths, bad queries, POST/PUT/PATCH/DELETE,
  forged Access headers), dumps again and asserts equality: provider `payg_do_activity` counters,
  `payment_events` journals, composite rentals, facilitator ledger, alarms (`_cf_METADATA`, `_cf_ALARM`) and
  the demo renter's rows are unchanged. Control: one owner read afterwards does change the dump. A fresh
  instance that only ever gets public requests answers `not_published` and its demo renter tables stay
  empty (no seeding), no provider DO is created.
- Honest limits: the first request to a never-used `DemoRenterDO` instantiates it, and its constructor runs
  `CREATE TABLE IF NOT EXISTS` (schema only, no row) — the deployed DO already exists. The Cache API stores
  public responses in Cloudflare's cache (not application state). The test uses
  `RECONCILE_INTERVAL_MS=600000` in Miniflare so the composites' background reconciler does not write during
  the measurement window (that background work runs with or without public traffic).

## 5. Headers, CORS, caching, limits

- All answers: `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self';
  connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`,
  `Cross-Origin-Resource-Policy: same-origin`. Public answers add `X-Robots-Tag: noindex, nofollow`.
- CORS: no `Access-Control-*` header is ever sent; a cross-origin `Origin` is 403; OPTIONS is 405. Other
  sites cannot read the API from a browser.
- Caching: public API 200s `Cache-Control: public, max-age=30` and Cache API with a canonical key built
  from the validated route only (unknown parameters are 400, so the key space is ≤ 6×51+5 entries); static
  files `max-age=300`; errors and all owner answers `no-store`.
- Rate: per isolate, 300 requests/min per `CF-Connecting-IP` → 429 + `Retry-After` (bounded map, 10 000
  clients). Best effort only (isolates are per data center and recycled); the zone rate-limit rule in the
  runbook (A-5) is the real limit.
- Work per cache miss: one RPC to one DO, one single-row SELECT, a JSON parse of a few KB.

## 6. Residual risks

| Risk | Mitigation / status |
|---|---|
| Access JWT signature not verified by the Worker (F-2, pre-existing) | Unchanged for owner paths. Public paths ignore Access headers entirely, so forged headers gain nothing there. Do not widen the Bypass beyond `/demo` (runbook §4 check: protected paths must answer Access's 302, not the Worker's 403). |
| A too-broad Bypass (e.g. whole hostname) | Worker still 403s every non-`/demo` path without Access headers, but forged headers would then pass (F-2). Runbook verification detects it; delete the application to revert. |
| Snapshot staleness shown as `LIVE` | Labeled via `data.demo.publishedAt` + note in the API; UI banner is an open question. |
| Scraping / volumetric load | Cache API + zone rule + per-isolate budget; the DO does one SELECT per miss. Cloudflare's DDoS protection applies to the zone. |
| Information disclosure through static files | The console files carry no data, keys or endpoints beyond relative API paths. |
| Bypass requests not in Access logs | Workers Logs record method/status/duration per request (no IP, path or header). |
