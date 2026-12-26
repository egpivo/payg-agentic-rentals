# Task 015: PAYG Backend on Cloudflare (Design)

Status: **Draft, design only.** Owner decisions recorded 2026-12-26 (§6): D-1 to D-14 decided as recommended (D-8 conditional on CF-0), D-15 deferred. Revised after the PR #42 review; D-2 re-decided by the owner on 2026-12-26 with the persisted, sealed per-renter MOCK key and three conditions (§3.4, §3.6, §6). No code, configuration or infrastructure changes. No deploy, no `wrangler login` or `publish`, no Cloudflare account, DNS or firewall changes. Payments stay **MOCK**. Gate E1 is not authorized. Nothing here changes `apps/rental-mcp/src/payments/`, GuardedSigner, the security tests or any existing ADR. The ADRs in §9 are **Proposed** drafts only.

Baseline: `main` at `2bc003d` (Task 014A, PR #39, and Gate E1-pre, PR #40, recorded).

Goal: describe how the current local, multi-process PAYG system (Node 22, `node:sqlite`, loopback HTTP, stdio MCP) could run on Cloudflare Workers, what has to change, and which decisions the owner must make first.

Non-goals: live or TestNet payments, facilitator/algod/indexer calls, MainNet, wallets or keys, deployment, removing the local Node runtime.

---

## 0. Where things are today (inventory)

| Component | Entry point | State | Talks to |
|---|---|---|---|
| Primitive provider (`rental-server`) | `apps/rental-server/src/main.ts`, one process per instance via `launch-providers.ts` (`child_process.spawn`) | own SQLite file (`db.ts`: `rentals`, `renewals`, `payment_events`, `access_tokens`, `releases`, `app_trace`), `PRAGMA user_version` migrations v1 to v3 | mock facilitator (loopback), device-sim (introspection, inbound) |
| Device simulator (`device-sim`) | `apps/device-sim/src/main.ts` | stateless apart from a per-call sequence; introspects every call live | `POST /internal/introspect` on its provider, `X-Introspect-Secret` |
| Composite provider | `apps/composite-provider/src/main.ts`, one process per composite | own SQLite file (`store.ts`: `composite_rentals`, `component_links`, `composite_events`, `catalog_snapshot`, `refund_intents`, `accounting_entries`, `issued_quotes`, `reservation_commitments`, `mock_payer`), secrets sealed with AES-256-GCM under a 0600 key file | component providers over the ordinary rental protocol (`client.ts`, injectable `FetchLike`), mock facilitator |
| Mock facilitator (+ mock algod/indexer) | `apps/rental-mcp/src/runtime/mock-facilitator-main.ts` | in-memory ledger, optional JSONL evidence | nothing (inbound only) |
| Customer MCP | `apps/rental-mcp/src/main.ts`, stdio | files in `PAYG_MCP_HOME`: `secrets.json` (renterKeys, access tokens), `payments.json` (payment journal), `policy.json`; ephemeral in-memory mock signing key | one provider URL and one device URL (loopback only) |
| Dashboard | `apps/rental-mcp/src/dashboard/main.ts` (`node:http`) | none (reads through `RentalReader`) | same MCP home and provider |
| Launcher / plugin | `integrations/payg-rentals/bin/payg.mjs` | profiles in `~/.payg/profiles/<name>.json` (`demo`, `readonly`) | spawns the MCP or dashboard |
| Topology runner | `apps/e2e/src/topology.ts`, `payg-up.ts`, `demo-up.ts` | temp dirs, free ports, random secrets | spawns everything above |

Security model today: every process binds `127.0.0.1` (`bindHost`, `BIND_HOST_NOT_LOOPBACK`); every settlement endpoint must be loopback (`settlementEndpoints`, `*_NOT_LOOPBACK`); the MCP installs a loopback-only network guard before any I/O (`runtime/network-guard.ts`); the OS user is the principal (ADR-A3); each provider child gets only its own secret (`launch-providers.ts` `childEnv`).

---

## 1. Storage: `node:sqlite` to Durable Objects (and where D1 fits)

### 1.1 What the code relies on

- **Synchronous, single-writer SQLite.** `immediate()` in `rental-server/src/db.ts` wraps read-decide-write logic in `BEGIN IMMEDIATE ... COMMIT`. 17 call sites in `service.ts`, 5 in `reconciler.ts`; `store.ts` uses the same helper.
- **Invariants enforced by the schema:** partial unique indexes `one_occupying_rental` (I1, one occupying rental per exclusive resource), `one_open_renewal`, `one_live_activation`, `one_live_renewal_payment` (I8); `payment_events.tx_id UNIQUE` is the atomic txid claim (I3); `access_tokens.rental_id UNIQUE`; `component_links.payment_tx_id UNIQUE`; `accounting_entries UNIQUE(rental_id, kind, component_key)`.
- **Lazy transitions inside the write transaction:** time-based ends are applied before the insert that I1 guards, so the read and the write must be in one transaction.
- **`.changes` checks** after conditional `UPDATE`s (`service.ts:761`, `:924`, `:975`; `store.ts:599`) to detect lost races.
- **Write-ahead intents across services:** a composite persists the renterKey, idempotency key and signed payment *before* the side effect. There is **no distributed transaction** today; cross-service consistency comes from idempotency and reconciliation.

### 1.2 Why Durable Objects, not D1, for the write path

| Need | Durable Object SQLite (`ctx.storage.sql`) | D1 |
|---|---|---|
| Read-decide-write in one transaction (I1 lazy expiry, txid claim) | Yes: `ctx.storage.transactionSync(fn)`, synchronous API, same shape as `immediate()` | No interactive transactions; `batch()` is atomic but cannot branch on a read inside the batch |
| Single writer per provider | Yes, one DO instance is single-threaded (like one Node process today) | Shared database; concurrency through the D1 front end |
| Partial unique indexes, CHECK, UNIQUE | SQLite, supported | SQLite, supported |
| Sync code reuse | High: `service.ts` and `store.ts` already use a synchronous API | Low: every query becomes `await`, transactions must be rewritten |
| Background work (reconciler) | Alarms (`ctx.storage.setAlarm`) per DO | Needs Cron Triggers plus a separate fan-out |

**Recommendation:** every stateful component becomes a Durable Object with its own SQLite storage. D1 is **not** used in the first phases. If a cross-tenant read model is wanted later (e.g. a public catalogue, metrics), D1 can be fed asynchronously from DO events; it would never be authoritative.

### 1.3 State mapping

| Today | Cloudflare | DO key (`idFromName`) | Consistency |
|---|---|---|---|
| Provider SQLite (6 tables) | `ProviderDO` | `<tenant>/<providerId>` | strong; all invariants inside one DO |
| Composite SQLite (9 tables) | `CompositeDO` | `<tenant>/<compositeId>` | strong per composite; across levels unchanged (write-ahead intents + idempotency + reconcile) |
| Device-sim per-call state | `DeviceDO`, or a module inside `ProviderDO` (D-4) | `<tenant>/<providerId>/device` | introspection stays live on every call |
| Mock facilitator ledger + JSONL | `MockFacilitatorDO` with a `settlements` table (txId UNIQUE keeps settle idempotent) | `<tenant>` singleton | strong |
| MCP `secrets.json`, `payments.json`, `policy.json`, **and the MCP tool layer + payment runtime** (§3.1) | `RenterDO` (SQLite storage; one row per record) | `<tenant>/<profile>` (tenant defined in §2.4) | strong; the only `PaymentCoordinator` for that renter identity; replaces file locks and atomic renames |
| MOCK payer key (today ephemeral per process) | `RenterDO`, sealed (§3.4, D-2 decided with conditions §3.6) | same | strong |
| `~/.payg/profiles/*.json` | OAuth grant (scopes) + `RenterDO` key | n/a | n/a |
| Topology config (`config/providers`, `config/composites`, `config/demo`) | bundled JSON (static import at build time); non-secret | n/a | read-only |

Reservations/holds, the lifecycle state machine (`HELD → SETTLING → ACTIVE → ENDED/EXPIRED`, `UNKNOWN`) and renewals all live inside `ProviderDO`, the same single-writer boundary as today. Rentals-of-rentals keep one DO per level: Composite A (`media-campaign`) and Composite B (`event-production`) are separate `CompositeDO` instances and talk to their components over the ordinary protocol, as they do today. Each level owns its holds, obligations and refund records.

### 1.4 Code change: a storage port, not a rewrite

Introduce a small `SqlPort` interface in `rental-server` (shared by `composite-provider`): `prepare(sql).get/all/run → {changes}` and `transaction(fn)`.

- **Node implementation:** wraps `DatabaseSync` exactly as today (WAL, `busy_timeout`, `BEGIN IMMEDIATE`). Behaviour unchanged; all existing tests must still pass.
- **DO implementation:** wraps `ctx.storage.sql.exec(sql, ...bindings)`; `transaction(fn)` = `ctx.storage.transactionSync(fn)`. `exec("BEGIN")` is not allowed in a DO, which is why `immediate()` must go through the port.
- **`.changes` must not come from `cursor.rowsWritten`.** `rowsWritten` is a billing metric that also counts index rows, and every caller tests `=== 1` (`service.ts:762`, `:925`, `:976`; `store.ts:600-601`), on tables with a PRIMARY KEY or UNIQUE index (`access_tokens`, `accounting_entries`). The DO `run()` returns `changes` from `SELECT changes()` executed right after the statement, inside the same synchronous call. CF-0 confirms this (R-3).
- About 90 `.prepare(` call sites in `service.ts` (52), `store.ts` (37) and `reconciler.ts` (3), plus the direct `store.db.prepare(...)` in `composite-provider/src/orchestrator.ts:721`, keep their SQL text. Only the handle type changes; the orchestrator access goes through the store's port as well.
- `isUniqueViolation()` (`db.ts:220-222`) matches the message text `UNIQUE constraint failed`. The DO error format must be checked in CF-0; if it differs, the port normalizes it (R-3).

### 1.5 Migrations

- `PRAGMA user_version` and most PRAGMAs are not available in DO SQLite. Replace them with a `_schema(version INTEGER)` table, used by both implementations. Migrations run in the DO constructor inside `ctx.blockConcurrencyWhile()`, so no request sees a half-migrated schema.
- v1 to v3 stay as they are (the v3 `payment_events` table rebuild is plain SQL). `journal_mode`, `busy_timeout` and `foreign_keys` PRAGMAs are Node-only. The migrations also use `PRAGMA table_info` (`db.ts:135`, `store.ts:244-250`); CF-0 must confirm it is allowed, or the port answers it from `sqlite_schema`. Phase 0 must also confirm whether foreign keys are enforced in DO SQLite (R-3).
- Every new tenant DO replays v1 to v3, including the v3 `DROP TABLE payment_events` rebuild. With zero rows this is harmless, but it runs under whatever FK enforcement DO SQLite applies, so it gets its own test.
- **Data migration: none.** Local demo databases are disposable (temp dirs per run). No production data exists. If the owner wants a fixture imported, a one-off SQL dump replay into a local miniflare DO is enough (D-13).

### 1.6 Transactions and concurrency caveats

- A DO is single-threaded, but `await` on an outbound `fetch` (facilitator settle, component calls) lets other requests run. Today's code already settles **outside** the transaction, after winning the txid claim inside it. That pattern carries over unchanged; it must not be "simplified" into one transaction spanning a fetch.
- `Date.now()` in Workers only advances across I/O. Hold expiry and `quote_until` are computed per request from the injected `Clock`, so the impact is small. Tests must use the injected clock, not wall-clock sleeps.
- **Alarms.** The reconciler `setInterval` (`rental-server/src/main.ts:80`, `composite-provider/src/main.ts:64`) becomes a DO alarm, but a DO has only **one** alarm slot, and an unconditional 5 s re-arm would keep every DO of every tenant awake forever (cost, and idle detection would never fire). Rules:
  - the reconciler deadline is set only while there is pending work (rows in `HELD`, `SETTLING`, `UNKNOWN`, open renewals, open refund intents or component obligations), at `RECONCILE_INTERVAL_MS` (default 5 s locally);
  - every DO records `last_activity_at` on each request;
  - the alarm is always `setAlarm(min(reconcileDeadline, last_activity_at + idleTtl))`; the handler runs whichever deadlines are due and re-arms with the next minimum;
  - DOs cannot be listed, so "deleting a tenant" (D-11, D-13) means each DO, when its idle deadline fires with no pending work, calls `ctx.storage.deleteAll()` on itself. A DO with pending work is not deleted; it keeps reconciling.

---

## 2. Topology: loopback processes to Workers + service bindings

### 2.1 Proposed layout

Per D-4(b), one Worker script per role. Only `payg-mcp` and `payg-dashboard` have public routes.

```
                    OAuth (workers-oauth-provider + upstream IdP), in payg-mcp
                                        │
 MCP client ─HTTPS /mcp─► payg-mcp ── McpAgent session DO (transport only) ──RPC──► RenterDO
                                                                         (McpServer, RentalAgent,
                                                                          PaymentCoordinator, GuardedSigner,
                                                                          journal, secrets, policy, MOCK key)
 Browser ─HTTPS /──────► payg-dashboard (Static Assets + GET /api) ──RPC (read-only)──► RenterDO
                                        │
            RenterDO ──fetch── ROUTER ─►│ payg-router (no DOs, no route): /t/<tenant>/p/<id>/…, /t/<tenant>/d/<id>/…
                                        ├──fetch──► payg-provider   ── ProviderDO  × {venue, av, livestream, ads}
                                        ├──fetch──► payg-composite  ── CompositeDO × {event-production, media-campaign}
                                        └──fetch──► payg-device     ── DeviceDO    × per provider with a device
 payg-composite ──fetch── ROUTER (components, including other composites)
 payg-provider, payg-composite ──RPC── FACILITATOR ─► payg-mock-facilitator ── MockFacilitatorDO (per tenant)
 payg-device ──RPC── PROVIDER_INTERNAL (introspect) ─► payg-provider
```

| Script | Public route | DO classes | Bindings it holds |
|---|---|---|---|
| `payg-mcp` | `/mcp`, OAuth endpoints | McpAgent session DO, `RenterDO` | `ROUTER` (fetch), OAuth KV |
| `payg-dashboard` | `/`, `/api/*` | none | `MCP` (RPC to `RenterDO` read methods only) |
| `payg-router` | none | none | `PROVIDER`, `COMPOSITE`, `DEVICE` (fetch) |
| `payg-provider` | none | `ProviderDO` | `FACILITATOR` (RPC); exposes `introspect` RPC |
| `payg-composite` | none | `CompositeDO` | `ROUTER` (fetch), `FACILITATOR` (RPC) |
| `payg-device` | none | `DeviceDO` | `PROVIDER_INTERNAL` (RPC `introspect`) |
| `payg-mock-facilitator` | none | `MockFacilitatorDO` | none |

`payg-composite` and `payg-router` bind each other (a composite's components can be composites, e.g. `media-campaign` → `event-production`, `config/composites/media-campaign.example.json:20`). Cyclic service bindings must be confirmed in local `wrangler dev`/Miniflare multi-worker mode (R-9); the fallback is for `payg-composite` to bind `PROVIDER` and itself (self-binding) and route by kind.

- **Rental protocol stays HTTP.** A composite still calls components through `client.ts` with a `FetchLike`. On Workers that `FetchLike` is the `ROUTER` binding wrapped as in §2.4, so a composite still cannot tell a primitive from another composite. `FetchLike` injection already exists, so this is wiring, not a protocol change.
- **Internal-only calls become RPC** on a `WorkerEntrypoint` with no HTTP route: device to provider introspection, provider to mock facilitator (`verify`, `settle`, the mock algod/indexer reads). They cannot be reached from the internet at all.
- **Process lifecycle replaced:** `child_process.spawn`, free-port allocation, readiness lines and temp dirs (`launch-providers.ts`, `topology.ts`) are not needed. A DO exists once it is addressed. Composite catalogue discovery (today a 30 × 1 s retry loop, `composite-provider/src/main.ts:52-60`) becomes a single bounded attempt per request or alarm, **never inside `blockConcurrencyWhile`** and never a sleep loop. Until discovery succeeds, the composite answers with a retryable error (or serves from `catalog_snapshot` as today), and the next attempt is scheduled through the alarm (§1.6).
- **Entry points:** `@hono/node-server` `serve()` is replaced by `export default { fetch: app.fetch }` / a DO `fetch` that calls the same Hono `createApp(...)`. Hono runs natively on Workers.

### 2.2 What replaces loopback-only security

Loopback was a cheap guarantee: nothing outside the machine could reach a provider, and nothing inside could reach the internet. On Cloudflare each part is replaced explicitly.

| Loopback guarantee | Replacement |
|---|---|
| Providers unreachable from outside | `payg-router`, `payg-provider`, `payg-composite`, `payg-device` and `payg-mock-facilitator` have **no routes and `workers_dev = false`**; reachable only through the service bindings in §2.1 |
| Settlement endpoints must be loopback (`settlementEndpoints`) | Workers build takes **no URLs** for settlement; it gets only a `Fetcher`/RPC binding to the mock facilitator. A URL-shaped facilitator config is refused at startup (`SETTLEMENT_URL_NOT_ALLOWED`) |
| MCP loopback-only network guard | `globalThis.fetch` wrapped at module load to refuse every URL; only binding `Fetcher`s are usable (same idea as `loopbackOnlyFetch`). Today's guard also hooks `node:net` connect (`runtime/network-guard.ts`); the Workers equivalent escape hatch is `connect()` from `cloudflare:sockets`, so the guard and the scanner cover it too (no Workers entry may import `cloudflare:sockets` or `node:net`). Plus a source scanner rule (extension of the Gate A2 scanner) that fails CI if a Workers entry imports `live-runtime`, `payments/live/*`, keystore or unlock modules. Workers has no platform-level egress deny, so this is in-process **defence in depth, not isolation**; the stronger guarantee is that no Workers build contains a live code path or any settlement URL |
| `X-Introspect-Secret` per provider | Introspection becomes RPC; the method is not exposed on HTTP. The secret check stays as defence in depth (constant-time compare as today) |
| renterKey (`X-Renter-Key`) authentication | Unchanged. It is the protocol's own authentication between a renter (MCP or composite) and a provider |
| Each provider child sees only its own secret | Per-instance introspection secrets = HKDF(role master, `<tenant>/<providerId>`). **Honest limit:** with one script per role (D-4(b)), both `payg-provider` and `payg-device` hold the role master, so each holds the secret of every instance of every tenant for that role. Isolation is per role, not per instance or per tenant, and is weaker than today's per-child secret. Acceptable for a MOCK sandbox because introspection is also only reachable by RPC; D-4(c) would be required for per-instance isolation |
| OS user is the principal (ADR-A3) | the tenant derived from the OAuth token (§2.4) |
| Dashboard: loopback bind, Host check, no CORS, strict CSP | Same headers and GET-only rules; Host check becomes "the configured hostname"; authentication per D-10, detailed in §3.2 (first-party session cookie) |

### 2.3 Secrets

The composite's 0600 key file and the provider introspection secrets become Worker secrets in a real deployment. For this design and all local work: `.dev.vars` generated with random values by a script, git-ignored, never committed or logged. No real keys exist anywhere because payments are MOCK. The composite `mock_payer` key stays a never-funded, randomly generated key, persisted sealed in its `CompositeDO` as today. The composite sealing key becomes **one** Worker secret shared by every tenant's composites (the per-file key is gone); this is acceptable for MOCK and is stated here so it is not mistaken for per-tenant isolation. The renter MOCK payer key is covered in §3.4.

### 2.4 Identity and URL scheme

Today every binding and hash depends on a URL: the MCP binds its secrets and journal to `cfg.providerUrl` and refuses a mismatch (`main.ts:47`, `:87-93`; `mock-runtime.ts:33`, `:52`), and composite configs embed `providerUrl`, `accessUrl` and `publicUrl` (`config/composites/*.example.json`). On Workers:

1. **Tenant.** `tenant = base32(sha256(iss + "\n" + sub))[0..26]`, computed by `payg-mcp` (and `payg-dashboard`) from the validated OAuth token only, never from client input, headers or tool arguments. Per D-11(a), one tenant = one IdP principal. Both profiles of that principal share the tenant (and so one sandbox provider network) and have separate renter identities: `RenterDO` key = `<tenant>/<profile>`. (This replaces the earlier `<tenant>/<sub>/<profile>`, which repeated the principal.)
2. **Canonical URLs.** Every provider, composite and device has one canonical URL string: `https://payg.internal/t/<tenant>/p/<id>` (device: `/t/<tenant>/d/<id>`). `payg.internal` is a reserved, never-resolved host name used only as an identifier inside the sandbox. This string is what the MCP journal/secrets bind to, what composite `component_links.provider_url`/`access_url` store and what quotes and commitments hash. Bundled configs carry provider ids, not URLs; the URL is built per tenant at DO start.
3. **Router rule.** `payg-router` accepts only `https://payg.internal/t/<tenant>/{p|d}/<id>/<path>`, checks that `<id>` exists in the bundled topology, and forwards to the role script with the DO name `<tenant>/<id>`. Anything else is 404.
4. **Tenant confinement.** The caller cannot be trusted to name the tenant: a binding caller is fully trusted by the platform. So each caller wraps its `FetchLike`: the `RenterDO` and `CompositeDO` know their own tenant (from their DO name) and their fetch wrapper rejects any URL whose tenant segment differs, and any absolute URL with another host. The router additionally requires an `X-Payg-Tenant` header equal to the URL tenant, set only by that wrapper. This is defence in depth inside one trust domain (all scripts are ours); it prevents a config or code bug from crossing tenants, not a malicious script.
5. **Test.** Cross-tenant isolation: a tenant-A renter or composite fetching a tenant-B URL is refused before the router forwards it; tenant-B state is unchanged.

Naming note: the repo's "Gate D1" (`runtime-d1*.test.ts`, `rental-mcp/src/main.ts:3`) is an earlier project gate and has nothing to do with Cloudflare D1.

---

## 3. MCP: stdio to remote MCP over HTTP with OAuth

### 3.1 Transport

**Where the code runs (decision of this design):** the whole MCP tool layer and payment runtime run **inside `RenterDO`**, one instance per renter identity `<tenant>/<profile>` (§2.4). That means `createMcpServer(...)` (`apps/rental-mcp/src/server.ts`), `RentalAgent`, `RentalReader`, `RentalLifecycle`, `PaymentCoordinator`, `GuardedSigner`, `PaymentJournal`, `SecretsStore` and the policy source are constructed in `RenterDO` and live as long as that DO instance.

- **Invariant (guarantee, D-2 condition 3, §3.6): exactly one `PaymentCoordinator` per renter identity.** Because one DO name maps to one live instance, there is never a second coordinator for the same journal. This is what makes a constant pid/host acceptable (§4.3). Any design that constructs a coordinator anywhere else (session DO, dashboard, a second DO class) violates the invariant and breaks the `CLAIM_OWNER_ALIVE` guarantee (P27/005.3.3, `docs/decisions/product-architecture-decisions.md:34`): `holderCheck` (`coordinator.ts:364-373`) would treat another live claimant with the same pid/host as its own orphan.
- **The McpAgent session DO is transport only.** The `agents` SDK `McpAgent` handles Streamable HTTP at `/mcp` and the per-session state the SDK needs. It does not build tools; it forwards each JSON-RPC message to `RenterDO` over RPC (`renter.handle(message, grantScopes)`), and `RenterDO` runs it against its `McpServer` instance through an in-memory transport. Two clients (or two sessions) of the same renter therefore share one `McpServer`, one coordinator and one journal, as one `PAYG_MCP_HOME` is shared today.
- **Why not the session DO:** `ProtectedJsonFile.update(fn)` takes a synchronous closure (`protected-file.ts:220-237`). The DO-backed implementation runs that closure under `RenterDO`'s `transactionSync`, which is only possible for code running inside `RenterDO`; a closure cannot be sent over RPC.
- **Startup and recovery.** Only local work runs in the constructor under `ctx.blockConcurrencyWhile()`: schema migration and `journal.read()`/secrets load. Network work (`agent.open()` provider binding check, `recoverPending()`, `coordinator.recoverAll()`, `main.ts:89-104`) runs as a **gated first step** outside `blockConcurrencyWhile`: the first tool call triggers it; until it has succeeded, every tool call (read tools included) fails with a retryable `RECOVERING` error, and a failed attempt is retried on the next call or alarm. This keeps "recovery finishes before the first tool call is served" without the risk that an unavailable provider makes `blockConcurrencyWhile` time out and reset the DO in a loop.
- **Scopes per call.** The token's scopes are passed with every forwarded message, not fixed at session start. `RenterDO` builds the tool list per scope set, and a call to a tool outside the current scopes is refused (`READ_ONLY`). If a refresh returns fewer scopes, the next `tools/list` shrinks and the session is told via `notifications/tools/list_changed`.
- **Dashboard reads** go to `RenterDO` read-only RPC methods that wrap the same `RentalReader`; they never touch the coordinator.

### 3.2 OAuth

- **Authorization server:** `@cloudflare/workers-oauth-provider` inside `payg-mcp`. It implements what MCP clients expect: OAuth 2.1 authorization code + PKCE, Dynamic Client Registration (RFC 7591), authorization server metadata (RFC 8414) and protected resource metadata (RFC 9728). Tokens are opaque and stored hashed in KV by the library.
- **Upstream identity provider** (D-6): recommended Auth0, which ADR-A3 notes is already used in the sibling repos; alternatives GitHub OAuth, Cloudflare Access (SaaS app), or Stytch. Local development uses a **stub IdP Worker** inside miniflare (fixed test users, no network), so nothing calls a real IdP before deploy is authorized.
- **Scopes:**

| Scope | Grants | Tools |
|---|---|---|
| `rentals:read` | read model, own rentals only | `list_rentals`, `get_composition`, `get_payment_evidence`, `get_policy`, catalogue/status reads |
| `rentals:reserve` | reserve, activate (MOCK pay), operate, release; implies `rentals:read` | the lifecycle tools registered today when `PAYG_MCP_CAPABILITY=reserve` |
| `dashboard:read` | dashboard API (GET only) | n/a |

No scope ever enables live payments; there is no `payments:live` scope.

- **Profiles:** `readonly` = a grant with `rentals:read` only. The server builds the tool list from the token's scopes, so write tools **do not exist** in that session, exactly as today (`READ_ONLY` / `PAYMENTS_DISABLED` behaviour unchanged). `demo` = `rentals:read rentals:reserve`. The profile is chosen on the consent screen and recorded in the grant; the renter identity is per profile (`RenterDO` key includes it), preserving "rentals of one profile are not visible in another" (`SKILL.md`).
- **Dashboard session (D-10).** `workers-oauth-provider` issues bearer tokens for API clients; it does not give a browser a first-party session. `payg-dashboard` therefore runs its own login: authorization code + PKCE against the same authorization server, then a signed, `HttpOnly`, `Secure`, `SameSite=Strict` session cookie holding the tenant and the selected profile (HMAC key = a dashboard secret). The API stays GET-only, so there is no state-changing request to forge; `Origin` is still checked as today. When a principal has both profiles, the dashboard shows a profile switcher and defaults to `demo`; each view shows only the selected profile's renter identity.
- The local stdio path (`payg.mjs`, `.mcp.json`) stays as it is; remote MCP is an additional entry for clients that need it (ChatGPT, Grok, Claude.ai connectors; see Task 011 Phase 2).

### 3.3 Custody (important)

ADR-A1 puts the MCP, and so the payer key, on the agent side, so that a server never holds a payer's keys. A hosted MCP signs on the server. In MOCK mode the key is a never-funded key on a pinned TestNet genesis that is only ever verified by the mock facilitator, so nothing of value is at risk, but the architecture would contradict ADR-A1 if it were ever extended to live mode. This needs an explicit owner decision (D-2) and, if accepted, a Proposed ADR (ADR-CF2, §9) stating that the hosted MCP is MOCK-only and that live signing never moves to Cloudflare without a new ADR. §3.4 changes the key from ephemeral to persisted; the owner re-decided D-2 on 2026-12-26 with three conditions (§3.6).

### 3.4 The renter MOCK payer key (changed: persisted, sealed)

Problem: today the MCP's MOCK key is generated per process (`runtime/mock-signing.ts:30-34`, `EphemeralMockSigningBackend`), and the payer is fixed at reserve time (`reservations.ts`; the provider stores `rentals.payer`). The provider refuses a payment from any other sender (`PAYER_MISMATCH`, `rental-server/src/service.ts:450-456`), and renewal intents use the stored payer (`service.ts:912`). A DO is evicted after short idle periods and on every code update. With an ephemeral key, every eviction would make activations of HELD rentals and renewals of ACTIVE rentals fail permanently. Locally this only happens on an MCP restart; on Workers it would be routine.

Proposed fix:
- **One stable MOCK key per renter identity**, generated randomly on first use in `RenterDO`, stored **sealed** (AES-256-GCM, key = HKDF(Worker secret, `<tenant>/<profile>`), AAD = renter id) in `RenterDO` storage, and loaded at DO start. It is never funded, never exported, never logged, never returned by a tool, and is registered with the redactor on load (as renterKeys are today). The address is derived from it as today.
- It is MOCK-only by construction: the Workers build has no live runtime, the network guard refuses every URL, and the only verifier is the mock facilitator. The composite already persists a sealed `mock_payer` key the same way (`composite-provider/src/store.ts`, `secrets.ts`), so this is the established pattern.
- `reset` (D-13) and idle-tenant deletion destroy the key together with the rentals that reference it; a new key is created only for a renter with no rentals left.
- Code location: a `PersistentMockSigningBackend` next to `EphemeralMockSigningBackend` in `rental-mcp/src/runtime/` (outside `payments/`), implementing the same `SigningBackend` interface used by the unchanged `GuardedSigner`.
- Test (CF-4 exit): reserve → activate → evict `RenterDO` → renew succeeds with the same payer; and the negative control: with the ephemeral backend the same sequence fails with `PAYER_MISMATCH`.

Alternative (not recommended): keep the key ephemeral and add an explicit re-key flow that releases or abandons every rental on eviction. That turns routine evictions into user-visible failures.

### 3.5 Spending policy and owner authority in the hosted MCP

The payment core is deny-by-default: without an owner-written `policy.json` every payment is denied (`runtime/mock-runtime.ts:6-7`). Locally the topology runner writes it (`apps/e2e/src/topology.ts:390-399`). Hosted rules:
- **Fixed MOCK policy per renter.** `RenterDO` writes a fixed policy when the renter identity is first created: the same limits as today's demo topology (`config/demo/d2-topology.json` `customer.policy`: `maxPerTx`, `maxPerSession`, `maxPerDay`). It is written through the unchanged `PaymentAuthority`/policy code, with the policy HMAC secret derived per renter from a Worker secret.
- **No tool and no scope can change it.** `rentals:reserve` cannot raise limits; there is no policy-write tool and no policy scope. Changing the hosted MOCK limits is a code/config change.
- **Owner authority.** There is no hosted "owner" principal and no hosted resolve tool for `SIGNING_CLAIM_UNRESOLVED`. With the single-coordinator invariant (§3.1) and the claim rules of §4.3, a claim from a previous DO incarnation is resolved by the coordinator's own recovery. If a claim is still stuck, the only remedy in the sandbox is `reset` (D-13), which discards the renter identity and its MOCK rentals.

### 3.6 Conditions of D-2 (owner, 2026-12-26)

The owner accepted the persisted, sealed per-renter MOCK key under three conditions. They are binding requirements for CF-4 and each is locked by a test (§5.1, §5.2).

1. **MOCK only; real keys never go to Cloudflare.** The hosted signing path exists only for `PAYG_PAYMENT_MODE=mock`. If any live or TestNet setting is present (`PAYG_PAYMENT_MODE=live`, a Gate E1 ack, `PROVIDER_LIVE_SETTLEMENT`, a keystore path, an algod/indexer/facilitator URL), `RenterDO` and `payg-mcp` **refuse to start** (fail closed with a typed error, no key generated, no tool served). The Workers bundle contains no live runtime, keystore, unlock or `payments/live/*` code (scanner rule, §2.2; CF-0 finding F-2: import specific payment modules, not `payments/index.ts`). No real, funded or TestNet key is ever imported into, generated for, or stored on Cloudflare.
   - Required tests: (a) each live/TestNet setting above makes `RenterDO` construction and the first `/mcp` call fail with the refusal code and no key row in storage; (b) the bundle scan finds no live/keystore/unlock module and no settlement URL; (c) the MOCK key only ever produces payments the mock facilitator accepts on the pinned genesis (no other verifier is reachable: outbound fetch refused).
2. **The sealing key lives in a Worker secret, never in code or DO data; destruction is tested.** The AES-256-GCM key that seals the MOCK key is derived (HKDF) from a Worker secret binding (`RENTER_SEAL_SECRET`; locally a random value in git-ignored `.dev.vars`). It is never a literal in code or config, never written to DO storage, KV or logs, and never returned by a tool. If the secret is missing or too short, `RenterDO` refuses to start. `reset` (D-13) and idle-tenant deletion destroy the sealed key row together with the renter's rentals (`deleteAll()`).
   - Required tests: (a) missing/short `RENTER_SEAL_SECRET` → refusal, no key generated; (b) a dump of the DO's storage contains only ciphertext (no seed, no secret, no derived key); (c) the sealed blob does not open with another renter's derived key (AAD/renter binding); (d) after `reset`, and after idle-tenant deletion, the key row is gone, the old address can no longer sign, and a later first use generates a different key; (e) logs and tool outputs never contain the seed or the secret (redactor test).
3. **Single coordinator per renter is a guarantee.** Exactly one `PaymentCoordinator`, inside the one `RenterDO` instance for `<tenant>/<profile>`, ever signs for that renter (§3.1). Evidence from CF-0 (`spikes/cf0/REPORT.md`, Q3): under `nodejs_compat`, `process.pid` is always `1`, `os.hostname()` is `"localhost"` and `process.kill` is not implemented, so `pidAlive()` is always false. Two sessions on one `RenterDO` shared one coordinator and produced one signature with the same txId; a reset mid-sign ended in `SIGNING_CLAIM_UNRESOLVED` as on Node; but a **second coordinator in the same DO** received the non-retryable `SIGNING_CLAIM_UNRESOLVED` instead of Node's retryable `SIGNING_IN_PROGRESS`. The payment core's claim logic is therefore only correct if no second coordinator exists, which is why this is a guarantee and not an optimization.
   - Required tests: (a) two concurrent MCP sessions of one renter → one coordinator instance (asserted by an instance counter), one signature, same txId; (b) no code path outside `RenterDO` constructs `PaymentCoordinator`/`GuardedSigner` (source scan over Workers entries); (c) a `RenterDO` reset mid-sign → `SIGNING_CLAIM_UNRESOLVED` and no second signature.

The read-only hosted MCP alternative (D-2(b)) was **rejected** by the owner: remote users must be able to complete a real (MOCK) rental.

---

## 4. Stays MOCK: what carries over and what changes

Payment mode is fixed to `mock` in every Workers build. There is no `live` code path in the bundle, no facilitator, algod or indexer URL, and no outbound internet access (§2.2). The mock facilitator keeps real verification (canonical axfer, Ed25519 signature, exact asset/amount/payTo on the pinned genesis), so MOCK keeps its current meaning.

### 4.1 Carries over unchanged (expected; to be confirmed in Phase 0)

- `packages/rental-domain` (domain rules, composition, read model; only `node:crypto` hashing).
- Hono apps: `rental-server/src/app.ts`, `device-sim/src/app.ts`, composite routes.
- Provider business logic: `service.ts` (reservation, activation, renewal, release, evidence, introspection), `reconciler.ts`, `payments.ts` gateway, apart from the storage port.
- Composite logic: `orchestrator.ts`, `composition.ts`, `protocol.ts`, `quotes.ts`, `settlement.ts`, `client.ts` (already `FetchLike`-injectable).
- MCP: `server.ts`, `read-tools.ts`, `reservations.ts`, `lifecycle.ts`, `provider-client.ts` (fetch-based).
- **Payment core `apps/rental-mcp/src/payments/`** (GuardedSigner, PaymentCoordinator, PaymentAuthority/policy, journal, intent, X402ProviderSubmitter): intended to be reused **as is**, with no edits. Storage is adapted underneath it (§4.2).
- `@x402/core`, `@x402/avm` (fetch-based), `zod`.

### 4.2 Must change (outside the payment core)

| Area | Change |
|---|---|
| `rental-server/src/db.ts`, `composite-provider/src/store.ts` | `SqlPort` (§1.4); `_schema` table instead of `user_version`; 0600 file checks become Node-only |
| `composite-provider/src/secrets.ts` | key from a binding/secret instead of a key file; AES-256-GCM sealing kept |
| `rental-mcp/src/protected-file.ts` (used by `secrets-store.ts`, `payments/journal.ts`, `payments/policy.ts`) | a second implementation of `ProtectedJsonFile` backed by `RenterDO` storage, used only by code running inside `RenterDO` (§3.1): same interface and error codes; the O_EXCL lock becomes the existing in-process queue plus `transactionSync`; atomic rename becomes one storage write. Selected at bundle time (module alias), so no file under `payments/` changes |
| `rental-mcp/src/runtime/mock-signing.ts` | add `PersistentMockSigningBackend` (sealed per-renter MOCK key, §3.4) beside the ephemeral one; same `SigningBackend` interface |
| `rental-mcp/src/runtime/mock-runtime.ts` | Workers variant that builds the runtime inside `RenterDO`, writes the fixed MOCK policy on first use (§3.5) and uses the persistent backend |
| `main.ts` files | Worker/DO entry points instead of `serve()`, `process.env`, `process.exit` |
| `launch-providers.ts`, `topology.ts`, `payg-up.ts`, `payg.mjs` | not used on Workers; kept for Node |
| `runtime/network-guard.ts` | Workers variant: refuse all URL fetches (§2.2) |
| `dashboard/server.ts` | `node:http` handler becomes a Hono/Workers handler with the same routes and headers; static files via Workers Static Assets |
| `mock-facilitator.ts` | `node:http` server becomes an RPC `WorkerEntrypoint`; ledger in `MockFacilitatorDO` |
| Live runtime, keystore, unlock, `payments/live/*`, CLI tools | **excluded** from every Workers bundle (scanner-enforced) |

### 4.3 Known risk to the "payment core unchanged" rule

`payments/coordinator.ts` uses `os.hostname()` (line 89), `process.pid` and a `pidAlive()` check (lines 303, 368–369, 428, 508) to decide whether a signing claim is orphaned. In workerd, `process.pid` and `process.kill` are not meaningful.

The semantics needed follow from the single-coordinator invariant (§3.1): for one renter identity, only one coordinator exists at a time, inside one `RenterDO` instance. So:
- a claim made by **this** DO instance and still in its `inflight` set is live (`CLAIM_OWNER_ALIVE`), exactly as today;
- a claim from a **previous** instance of the same DO (before an eviction or reset) is orphaned, because that instance can no longer be running.

A shim can provide this outside `payments/`: `process.pid` = a random per-instance value generated at DO start (so a previous incarnation's pid always differs), `os.hostname()` = a constant, and `process.kill(pid, 0)` throwing `ESRCH` for any pid other than the current one (so `pidAlive` reports previous incarnations as dead). This is only correct **because** of the single-coordinator invariant; with two coordinators in one isolate sharing the shimmed pid, `holderCheck` would misjudge a live claim. Whether `nodejs_compat` lets these globals be overridden for code under `payments/`, without editing it, is the main Phase 0 question (R-4). If it needs a change, it requires a separate owner approval (D-8). The design does not assume one.

Other compatibility items for Phase 0 (R-1 to R-5, §7): `node:crypto` Ed25519 `createPrivateKey`/`sign`/`verify` and AES-256-GCM `createCipheriv` under `nodejs_compat`; `@algorandfoundation/algokit-utils` (alpha) bundling in workerd; foreign key enforcement in DO SQLite.

---

## 5. Testing strategy and phased rollout

### 5.1 Testing (all local, no deploy)

- **The Node suite stays authoritative.** `npm test` (677 tests at 014A) runs unchanged on every phase. Security tests and GuardedSigner tests are not modified.
- **Workers tests** run in workerd through **Miniflare's programmatic API from `node:test`** (D-9): one Miniflare instance per test file with the service bindings and DO classes of §2.1, in-memory DO storage, the stub IdP. This keeps one test runner. Alternative: `@cloudflare/vitest-pool-workers`.
- **Storage port parity:** the same invariant tests (I1, I3, I8, idempotency, `.changes === 1` races on indexed tables, migrations v1 to v3 on an empty DO, unique-violation detection) run against both `SqlPort` implementations.
- **Topology E2E:** a Workers port of `demo:e2e` (D2 topology: 4 primitives, 2 composites, component-unavailable drill, recovery) running in Miniflare. Crash/restart drills use `abortAllDurableObjects()`/DO reset to replay recovery. Today's evidence checks open provider SQLite files read-only (`apps/e2e/src/storyline.ts:23`, `visibility.ts:10`); on Workers they read through a test-only debug RPC on each DO (`dumpTables()`, compiled only into the Miniflare test build, never into a deployable bundle).
- **D-2 condition tests (CF-4 exit, §3.6):** MOCK-only refusal in live/TestNet configuration and bundle scan (condition 1); sealing key only from the Worker secret, ciphertext-only storage, destruction on `reset` and tenant deletion (condition 2); one coordinator per renter (condition 3).
- **Renter-identity tests (CF-4):** two MCP sessions on one renter identity hit the same `RenterDO` and one coordinator (concurrent activate on the same rental: one signs, the other sees the claim); a `RenterDO` reset in the middle of signing resolves the claim on the next start; eviction → renew uses the same payer (§3.4); recovery with an unavailable provider returns `RECOVERING` and never resets the DO (§3.1).
- **Tenant and alarm tests:** cross-tenant fetch refused (§2.4); a DO with no pending work stops re-arming the reconciler; idle deletion fires only without pending work (§1.6).
- **Network isolation test:** every Workers entry is exercised with an outbound `fetch` to a public URL and must refuse it; the Gate A2 scanner covers Workers entries.
- **Manual:** `wrangler dev --local` (no login needed), with `WRANGLER_SEND_METRICS=false`. Never `wrangler deploy`, `publish`, `login` or remote bindings.
- **MCP:** an MCP client (SDK Streamable HTTP client) in tests does DCR, PKCE against the stub IdP, and checks that `readonly` tokens see no write tools and that `demo` tokens can complete reserve → activate → operate → release in MOCK.

### 5.2 Phases

| Phase | Scope | Exit criteria | Touches Node behaviour? | Gated by |
|---|---|---|---|---|
| **CF-0 Spike** | Throwaway branch: run `rental-domain`, `@x402/*`, algokit, the payment core's crypto and the coordinator claim path in Miniflare; DO `SqlPort` semantics (`changes()`, PRAGMAs, error text, FK rebuild); pid/host shim; eviction → renew with ephemeral vs persisted key | written compatibility report (R-1 to R-5, R-8, R-9); answer to §4.3; go/no-go on D-8(a) | no | D-12 (dev deps) |
| **CF-1 Storage port** | `SqlPort` + `_schema` table in `rental-server` and `composite-provider` (Node implementation only), including `orchestrator.ts:721` | full Node suite green; no behaviour change | refactor only | CF-0 report (port interface designed once) |
| **CF-2 Primitive on Workers** | `ProviderDO`, `DeviceDO`, `MockFacilitatorDO` (RPC), `payg-router`, fetch guard, identity/URL scheme | single-provider lifecycle E2E in Miniflare; parity tests green | no | D-3, D-4, D-5 |
| **CF-3 Recursive composites** | `CompositeDO`, multiplexed alarms, bounded catalogue discovery | D2 topology E2E + drills + cross-tenant test in Miniflare | no | D-11, D-13 |
| **CF-4 Remote MCP** | `payg-mcp` with `McpAgent` (transport), `RenterDO` (tool layer + runtime), `workers-oauth-provider`, stub IdP, `ProtectedJsonFile` DO backend, persistent MOCK key, fixed policy | scopes/profiles tests; renter-identity tests (§5.1); **all D-2 condition tests of §3.6 green** (MOCK-only refusal, sealing secret, key destruction, single coordinator); full MOCK lifecycle through remote MCP; payment core diff = 0 | no | D-2 (decided with conditions), D-6, D-7, D-8 outcome, D-12(b) runtime deps |
| **CF-5 Dashboard** | Static Assets + GET API + first-party session cookie | port of `dashboard-check` | no | D-10 |
| **CF-6 Staging deploy** | **Out of scope; needs separate owner authorization** (account, domain, IdP tenant, secrets) | n/a | n/a | D-15 |

Live mode on Cloudflare is not a phase. It would need Gate E1, a new custody ADR and a new task.

---

## 6. Decisions needed from owner

Each has options and a recommendation. **Owner answer (2026-12-26): accept every recommendation as written.** D-8 stays conditional on the CF-0 report, and D-15 is deferred to a separate gate. These decisions do not by themselves authorize any implementation, deploy or payment-core change; each phase still needs its own task. The ADR-CF drafts in §9 remain **Proposed**.

1. **D-1 Scope of hosting.** (a) Everything: providers, composites, devices, mock facilitator, MCP, dashboard. (b) Only MCP + dashboard on Cloudflare; providers stay local (requires exposing them, contradicts loopback). (c) Only providers on Cloudflare; MCP stays stdio. **Recommendation: (a)**, as a self-contained MOCK "PAYG cloud sandbox"; (b) is the worst option for security.
   - **Decided (owner, 2026-12-26):** (a) host everything on Cloudflare as a self-contained MOCK sandbox.
2. **D-2 Server-side signing vs ADR-A1.** (a) Accept a hosted MCP that signs with an ephemeral, never-funded MOCK key; record ADR-CF2 "hosted MCP is MOCK-only; live signing never on Cloudflare without a new ADR". (b) Hosted MCP is read-only (`rentals:read` only); reserving stays on local stdio. (c) Client-side signing (out of MCP's current model). **Recommendation: (a)** with the hard MOCK-only rule; (b) as a fallback if (a) is unacceptable.
   - **Decided (owner, 2026-12-26):** (a) a hosted MCP may sign only with an ephemeral, never-funded MOCK key, under the MOCK-only rule of ADR-CF2 (the ADR itself stays Proposed).
   - Superseded: the ephemeral key breaks activation and renewal after every `RenterDO` eviction (review of PR #42, M-1; confirmed by CF-0 Q4: `SIGNING_OUTCOME_UNKNOWN` / `PAYER_MISMATCH`).
   - **Decided (owner, 2026-12-26), replaces the decision above:** (a) with the new wording: *"A hosted MCP may sign only with a never-funded MOCK key: one key per renter identity, generated randomly in `RenterDO`, stored sealed in that DO's storage, never exported, logged or returned by a tool, and destroyed by `reset` or idle-tenant deletion; under the MOCK-only rule of ADR-CF2."* Conditions (§3.6): (1) MOCK only: in live or TestNet mode this path refuses to start, locked by a test; real keys never go to Cloudflare. (2) The sealing key lives in a Worker secret, never in code or DO data; destroying the MOCK key on `reset` or tenant deletion is covered by a test. (3) The single-coordinator-per-renter invariant is a guarantee of this design (§3.1), with the CF-0 evidence (`spikes/cf0/REPORT.md`). Option (b), a read-only hosted MCP, is **rejected**: remote users must be able to complete a real (MOCK) rental.
3. **D-3 Storage.** (a) DO SQLite as the source of truth, no D1 in phases 1 to 5. (b) D1 for everything (requires rewriting transactions as batches; loses read-decide-write). (c) DO + D1 read model from the start. **Recommendation: (a)**; revisit D1 only for a cross-tenant read model.
   - **Decided (owner, 2026-12-26):** (a) Durable Object SQLite is the source of truth; no D1 in phases CF-1 to CF-5.
4. **D-4 Script and isolation layout.** (a) One `payg-network` script with all provider/composite/device DO classes; per-instance secrets via HKDF. (b) One script per role (provider, composite, device, facilitator). (c) One script per provider instance (closest to today's per-process secret isolation; most config). **Recommendation: (b)** for CF-2/CF-3 (clear role boundaries, still manageable locally); (a) acceptable if local dev simplicity matters more.
   - **Decided (owner, 2026-12-26):** (b) one script per role for CF-2 and CF-3.
5. **D-5 Internal protocol.** (a) Rental protocol over HTTP via service bindings; introspection and facilitator as RPC. (b) Everything RPC. **Recommendation: (a)**; it keeps "a composite cannot tell a primitive from a composite" and the existing tests' protocol contract.
   - **Decided (owner, 2026-12-26):** (a) rental protocol over HTTP via service bindings; introspection and facilitator as RPC.
6. **D-6 OAuth upstream IdP.** (a) Auth0 (already used in sibling repos, ADR-A3). (b) GitHub OAuth (fastest for a hackathon audience). (c) Cloudflare Access. (d) Stytch. Authorization server in all cases: `@cloudflare/workers-oauth-provider`. **Recommendation: (a) Auth0**, with a local stub IdP until deploy is authorized. Choose (b) if no Auth0 tenant is available.
   - **Decided (owner, 2026-12-26):** (a) Auth0 upstream behind `@cloudflare/workers-oauth-provider`, with a local stub IdP until deploy is authorized.
7. **D-7 Profile mapping.** (a) Scopes on one `/mcp` endpoint (`readonly` = `rentals:read`, `demo` = `+rentals:reserve`), renter identity per (sub, profile). (b) Separate endpoints `/mcp/demo`, `/mcp/readonly`. **Recommendation: (a)**; the tool list is built from the scopes, so write tools do not exist in read-only sessions.
   - **Decided (owner, 2026-12-26):** (a) scopes on one `/mcp` endpoint; renter identity per (sub, profile).
8. **D-8 Payment-core exception.** If CF-0 shows that `payments/coordinator.ts` (pid/host/`pidAlive`) or another payment-core file cannot run under workerd with shims alone: (a) shims outside `payments/` only; if impossible, stop at CF-3. (b) Authorize a minimal, separately reviewed change inside `payments/` with all security tests unchanged and green. (c) Drop remote MCP signing (equivalent to D-2(b)). **Recommendation: try (a); if it fails, decide between (b) and (c) with the CF-0 report in hand.**
   - **Decided (owner, 2026-12-26):** try (a), shims outside `payments/` only; revisit (b) versus (c) with the CF-0 report. This decision authorizes no change inside `payments/`.
9. **D-9 Workers test runner.** (a) Miniflare programmatic API from `node:test`. (b) `@cloudflare/vitest-pool-workers` (adds vitest). **Recommendation: (a)**, one runner and one CI command.
   - **Decided (owner, 2026-12-26):** (a) Miniflare programmatic API from `node:test`.
10. **D-10 Dashboard authentication.** (a) Same OAuth as MCP (session cookie, `dashboard:read`). (b) Cloudflare Access in front. (c) Public read-only demo data. **Recommendation: (a)**; it shows the caller only their own rentals, as today.
   - **Decided (owner, 2026-12-26):** (a) same OAuth as MCP (session cookie, `dashboard:read`).
11. **D-11 Tenancy.** (a) Per-principal sandbox: each user gets an isolated copy of the topology (DO names prefixed with a tenant id). (b) One shared provider network for all users (realistic contention on exclusive resources, but users block each other's demos). **Recommendation: (a)**, with a cleanup alarm that deletes idle tenants (D-13).
   - **Decided (owner, 2026-12-26):** (a) per-principal sandbox with tenant-prefixed DO names and an idle-tenant cleanup alarm.
12. **D-12 New dependencies.** `wrangler`, `miniflare`, `@cloudflare/workers-types` (dev), `agents`, `@cloudflare/workers-oauth-provider` (runtime), exact pinned versions, `npm audit` clean. (a) Approve. (b) Approve dev-only now, runtime packages at CF-4. **Recommendation: (b).**
   - **Decided (owner, 2026-12-26):** (b) dev-only dependencies approved now (exact pins, `npm audit` clean); runtime packages approved at CF-4.
13. **D-13 Data lifecycle.** (a) Sandbox state is disposable: idle tenants deleted after N days (proposal: 7), plus a `reset` action. (b) Keep everything. **Recommendation: (a)**; no data migration from local SQLite files.
   - **Decided (owner, 2026-12-26):** (a) disposable sandbox state: idle tenants deleted after 7 days, plus a `reset` action; no data migration.
14. **D-14 Keep the local runtime.** (a) Node + stdio remains the reference runtime; Cloudflare is an additional target. (b) Cloudflare replaces it. **Recommendation: (a)**; the hackathon demo and all evidence are on the local runtime.
   - **Decided (owner, 2026-12-26):** (a) Node + stdio remains the reference runtime; Cloudflare is an additional target.
15. **D-15 Deploy authorization (future).** Which Cloudflare account, domain and environment, and who holds secrets. **Recommendation:** not decided now; a separate gate before CF-6.
   - **Deferred (owner, 2026-12-26):** deferred to a separate gate before CF-6; nothing about account, domain, environment or secrets is decided.

---

## 7. Risks and open questions (for CF-0)

| # | Risk | Check |
|---|---|---|
| R-1 | `node:crypto` Ed25519 key objects / sign / verify and AES-256-GCM under `nodejs_compat` | run the signer and mock facilitator verify in Miniflare |
| R-2 | `@algorandfoundation/algokit-utils` 10.0.0-alpha bundling and runtime in workerd | bundle with wrangler, run the encode/decode tests |
| R-3 | DO SQLite: foreign keys, partial unique indexes, table rebuild migration on an empty DO, `PRAGMA table_info`, unique-violation error text | run the v1 to v3 migration and invariant tests on the DO `SqlPort` |
| R-4 | Coordinator claim semantics without real pids (§4.3): what `process.pid`, `os.hostname()` and `process.kill` return under `nodejs_compat`, and whether a shim outside `payments/` reaches the code under `payments/` | two sessions on one `RenterDO` (one coordinator), and a DO reset mid-sign; answer feeds D-8 |
| R-5 | Hidden `node:fs`/`node:os`/`node:net`/`node:http` imports pulled into Workers bundles | bundle analysis + scanner rule |
| R-6 | Time frozen within a request | all time via the injected clock; review sleeps in tests |
| R-7 | DO CPU/duration limits on long composite fan-outs; subrequest limits per invocation and service-binding chain depth for MCP → router → composite A → router → composite B → router → provider → facilitator RPC | measure the D2 topology E2E; count subrequests per tool call; composite budget/timeouts already exist |
| R-8 | `.changes` semantics: `rowsWritten` vs `SELECT changes()` (§1.4) | run every `=== 1` path on the DO port |
| R-9 | Cyclic service bindings (`payg-composite` ↔ `payg-router`) in local multi-worker dev | Miniflare multi-worker config; fallback in §2.1 |
| R-10 | Eviction → renew with ephemeral vs persisted MOCK key (§3.4) | Miniflare DO reset between activate and renew |

---

## 8. Safety declaration for this task

- Documentation only: this file is the only change.
- No deploy, no `wrangler login`/`publish`, no Cloudflare/DNS/firewall changes, no Cloudflare account. Network use: the npm registry, and `git push` of this feature branch to GitHub (Draft PR #42).
- No wallets, keys or secrets created or handled.
- `apps/rental-mcp/src/payments/`, GuardedSigner and the security tests are unchanged (`git diff main -- apps/rental-mcp/src/payments | wc -l` = 0).
- Existing ADRs are unchanged; §9 contains Proposed drafts only.

---

## 9. Proposed ADR drafts (not accepted)

These follow the format of `docs/decisions/*.md`. They are **Proposed** and are not added to those files until the owner accepts them.

### ADR-CF1 — Durable Objects are the source of truth on Cloudflare
- Status: **Proposed.**
- Decision: each provider, composite, device, mock facilitator and renter is a Durable Object with its own SQLite storage; transactions use `transactionSync` through a `SqlPort` shared with the Node runtime (`changes` from `SELECT changes()`). The MCP tool layer and payment runtime run inside the renter's DO, which is the only payment coordinator for that renter. D1 is not authoritative.
- Evidence: `immediate()` read-decide-write transactions and partial unique indexes (`rental-server/src/db.ts`); D1 has no interactive transactions.

### ADR-CF2 — The hosted MCP is MOCK-only
- Status: **Proposed** (D-2 decided by the owner 2026-12-26 with conditions; the ADR itself is not yet accepted).
- Decision: a Cloudflare-hosted MCP may sign only with a never-funded MOCK key, one per renter identity, generated randomly in its `RenterDO`, persisted sealed in that DO's storage, never exported, logged or returned by a tool, and destroyed by `reset` or idle-tenant deletion. Live or TestNet signing on Cloudflare requires a new ADR and Gate E1. ADR-A1 remains in force for any live mode.
- Conditions (each locked by a test, §3.6): (1) MOCK only: with any live or TestNet setting the hosted signing path refuses to start; real keys never go to Cloudflare. (2) The sealing key is derived from a Worker secret, never in code, config or DO data; key destruction on `reset` and tenant deletion is tested. (3) Exactly one `PaymentCoordinator` per renter identity, inside its `RenterDO` (CF-0 evidence: `spikes/cf0/REPORT.md`, Q3).
- Rejected alternative: read-only hosted MCP (D-2(b)); remote users must be able to complete a real (MOCK) rental.

### ADR-CF3 — No public route to providers; bindings instead of loopback
- Status: **Proposed.**
- Decision: one Worker script per role (D-4(b)); the router, provider, composite, device and facilitator scripts have no routes and are reachable only via service bindings/RPC. Workers builds accept no settlement URLs and refuse all URL fetches. Tenant is derived from the OAuth token only and every cross-DO fetch is confined to the caller's tenant (§2.4).

### ADR-CF4 — Remote MCP authorization
- Status: **Proposed** (depends on D-6, D-7).
- Decision: `@cloudflare/workers-oauth-provider` (OAuth 2.1, PKCE, DCR, RFC 9728 metadata) with an upstream IdP; scopes `rentals:read`, `rentals:reserve`, `dashboard:read`, checked on every call; tools are registered per scope; tenant = hash(iss, sub); renter identity per (tenant, profile). Extends ADR-A3 (which deferred remote MCP with Auth0 to a later phase).

---

## 10. Review response (PR #42 blind review of `aa0e855`)

| Finding | Status | Where |
|---|---|---|
| B-1 where the MCP tool layer and coordinator run | fixed: everything runs in `RenterDO`; single-coordinator invariant | §3.1, §4.3, §5.1, ADR-CF1 |
| M-1 ephemeral MOCK key vs eviction | fixed (persisted, sealed per renter); D-2 decided by the owner 2026-12-26 with three conditions | §3.4, §3.6, §6 D-2, ADR-CF2 |
| M-2 `rowsWritten` vs `changes` | fixed: `SELECT changes()` | §1.4, R-8 |
| M-3 tenant and URL scheme | fixed: new section | §2.4, ADR-CF3 |
| M-4 single alarm slot, idle cost | fixed: conditional reconciler, multiplexed alarm, self-`deleteAll()` | §1.6 |
| M-5 spending policy and owner authority | fixed: fixed MOCK policy per renter, no write path, `reset` as remedy | §3.5 |
| M-6 layout not updated for D-4(b) | fixed: diagram and bindings table redrawn; secret isolation stated honestly | §2.1, §2.2 |
| M-7 recovery inside `blockConcurrencyWhile` | fixed: local work only; network recovery gated (`RECOVERING`) | §3.1, §2.1 |
| m-1 `orchestrator.ts:721`, e2e SQLite readers | fixed | §1.4, §5.1 |
| m-2 `PRAGMA table_info`, rebuild on new DO | fixed | §1.5, R-3 |
| m-3 unique-violation message text | fixed | §1.4, R-3 |
| m-4 `cloudflare:sockets`, defence in depth | fixed | §2.2 |
| m-5 dashboard cookie session, profile choice | fixed | §3.2 |
| m-6 scopes on refresh | fixed: checked per call | §3.1 |
| m-7 "Gate D1" vs Cloudflare D1 | fixed | §2.4 note |
| m-8 shared composite sealing key | fixed (stated) | §2.3 |
| m-9 phases ↔ decisions | fixed: "Gated by" column | §5.2 |
| m-10 subrequest and binding-chain limits | fixed | R-7 |
