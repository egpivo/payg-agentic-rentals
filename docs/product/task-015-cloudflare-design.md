# Task 015: PAYG Backend on Cloudflare (Design)

Status: **Draft, design only.** Owner decisions recorded 2026-12-26 (§6): D-1 to D-14 decided as recommended (D-8 conditional on CF-0), D-15 deferred. No code, configuration or infrastructure changes. No deploy, no `wrangler login` or `publish`, no Cloudflare account, DNS or firewall changes. Payments stay **MOCK**. Gate E1 is not authorized. Nothing here changes `apps/rental-mcp/src/payments/`, GuardedSigner, the security tests or any existing ADR. The ADRs in §9 are **Proposed** drafts only.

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
| MCP `secrets.json`, `payments.json`, `policy.json` | `RenterDO` (SQLite or KV storage API; one row per record) | `<tenant>/<oauth sub>/<profile>` | strong; replaces file locks and atomic renames |
| `~/.payg/profiles/*.json` | OAuth grant (scopes) + `RenterDO` key | n/a | n/a |
| Topology config (`config/providers`, `config/composites`, `config/demo`) | bundled JSON (static import at build time); non-secret | n/a | read-only |

Reservations/holds, the lifecycle state machine (`HELD → SETTLING → ACTIVE → ENDED/EXPIRED`, `UNKNOWN`) and renewals all live inside `ProviderDO`, the same single-writer boundary as today. Rentals-of-rentals keep one DO per level: Composite A (`media-campaign`) and Composite B (`event-production`) are separate `CompositeDO` instances and talk to their components over the ordinary protocol, as they do today. Each level owns its holds, obligations and refund records.

### 1.4 Code change: a storage port, not a rewrite

Introduce a small `SqlPort` interface in `rental-server` (shared by `composite-provider`): `prepare(sql).get/all/run → {changes}` and `transaction(fn)`.

- **Node implementation:** wraps `DatabaseSync` exactly as today (WAL, `busy_timeout`, `BEGIN IMMEDIATE`). Behaviour unchanged; all existing tests must still pass.
- **DO implementation:** wraps `ctx.storage.sql.exec(sql, ...bindings)`; `.changes` comes from `cursor.rowsWritten`; `transaction(fn)` = `ctx.storage.transactionSync(fn)`. `exec("BEGIN")` is not allowed in a DO, which is why `immediate()` must go through the port.
- About 90 `.prepare(` call sites in `service.ts` (52), `store.ts` (37) and `reconciler.ts` (3) keep their SQL text. Only the handle type changes.

### 1.5 Migrations

- `PRAGMA user_version` and most PRAGMAs are not available in DO SQLite. Replace them with a `_schema(version INTEGER)` table, used by both implementations. Migrations run in the DO constructor inside `ctx.blockConcurrencyWhile()`, so no request sees a half-migrated schema.
- v1 to v3 stay as they are (the v3 `payment_events` table rebuild is plain SQL). `journal_mode`, `busy_timeout` and `foreign_keys` PRAGMAs are Node-only. Phase 0 must confirm whether foreign keys are enforced in DO SQLite (R-3).
- **Data migration: none.** Local demo databases are disposable (temp dirs per run). No production data exists. If the owner wants a fixture imported, a one-off SQL dump replay into a local miniflare DO is enough (D-13).

### 1.6 Transactions and concurrency caveats

- A DO is single-threaded, but `await` on an outbound `fetch` (facilitator settle, component calls) lets other requests run. Today's code already settles **outside** the transaction, after winning the txid claim inside it. That pattern carries over unchanged; it must not be "simplified" into one transaction spanning a fetch.
- `Date.now()` in Workers only advances across I/O. Hold expiry and `quote_until` are computed per request from the injected `Clock`, so the impact is small. Tests must use the injected clock, not wall-clock sleeps.
- The reconciler `setInterval` (`rental-server/src/main.ts:80`, `composite-provider/src/main.ts:64`) becomes a DO alarm that re-arms itself after `runOnce()`. Interval as today (`RECONCILE_INTERVAL_MS`, default 5 s for local E2E).

---

## 2. Topology: loopback processes to Workers + service bindings

### 2.1 Proposed layout

```
                 OAuth (workers-oauth-provider + upstream IdP)
                                   │
 MCP client ──HTTPS /mcp──► payg-mcp Worker ── McpAgent session DO ──► RenterDO (per sub × profile)
 Browser ──HTTPS /──────► payg-dashboard (Static Assets + GET /api, same OAuth session)
                                   │  service binding (no public route)
                                   ▼
                         payg-network Worker  (router: /t/<tenant>/p/<providerId>/…)
                           ├─ ProviderDO   × {venue, av, livestream, ads}
                           ├─ DeviceDO     × per provider with a device
                           ├─ CompositeDO  × {event-production, media-campaign}
                           └─ (RPC) payg-mock-facilitator Worker ── MockFacilitatorDO
```

- **Rental protocol stays HTTP.** A composite still calls components through `client.ts` with a `FetchLike`. On Workers that `FetchLike` is the router's service binding (`env.NETWORK.fetch(...)`), so a composite still cannot tell a primitive from another composite. `FetchLike` injection already exists, so this is wiring, not a protocol change.
- **Internal-only calls become RPC** on a `WorkerEntrypoint` with no HTTP route: device to provider introspection, provider to mock facilitator (`verify`, `settle`, the mock algod/indexer reads). They cannot be reached from the internet at all.
- **Process lifecycle replaced:** `child_process.spawn`, free-port allocation, readiness lines and temp dirs (`launch-providers.ts`, `topology.ts`) are not needed. A DO exists once it is addressed. Composite catalogue discovery (`main.ts` retry loop) runs on the first request or first alarm and uses `catalog_snapshot` as today.
- **Entry points:** `@hono/node-server` `serve()` is replaced by `export default { fetch: app.fetch }` / a DO `fetch` that calls the same Hono `createApp(...)`. Hono runs natively on Workers.

### 2.2 What replaces loopback-only security

Loopback was a cheap guarantee: nothing outside the machine could reach a provider, and nothing inside could reach the internet. On Cloudflare each part is replaced explicitly.

| Loopback guarantee | Replacement |
|---|---|
| Providers unreachable from outside | `payg-network` and `payg-mock-facilitator` have **no routes and `workers_dev = false`**; reachable only through service bindings from `payg-mcp` / `payg-dashboard` |
| Settlement endpoints must be loopback (`settlementEndpoints`) | Workers build takes **no URLs** for settlement; it gets only a `Fetcher`/RPC binding to the mock facilitator. A URL-shaped facilitator config is refused at startup (`SETTLEMENT_URL_NOT_ALLOWED`) |
| MCP loopback-only network guard | `globalThis.fetch` wrapped at module load to refuse every URL; only binding `Fetcher`s are usable (same idea as `loopbackOnlyFetch`). Plus a source scanner rule (extension of the Gate A2 scanner) that fails CI if a Workers entry imports `live-runtime`, `payments/live/*`, keystore or unlock modules |
| `X-Introspect-Secret` per provider | Introspection becomes RPC; the method is not exposed on HTTP. The secret check stays as defence in depth (constant-time compare as today) |
| renterKey (`X-Renter-Key`) authentication | Unchanged. It is the protocol's own authentication between a renter (MCP or composite) and a provider |
| Each provider child sees only its own secret | Per-instance secrets derived inside the network Worker with HKDF(master, `<tenant>/<providerId>`), so a DO only ever holds its own. Separate scripts per provider would give stronger isolation (D-4) |
| OS user is the principal (ADR-A3) | OAuth `sub` from the IdP, plus `<tenant>` (D-11) |
| Dashboard: loopback bind, Host check, no CORS, strict CSP | Same headers and GET-only rules; Host check becomes "the configured hostname"; authentication via the OAuth session cookie (D-10) |

### 2.3 Secrets

The composite's 0600 key file and the provider introspection secrets become Worker secrets in a real deployment. For this design and all local work: `.dev.vars` generated with random values by a script, git-ignored, never committed or logged. No real keys exist anywhere because payments are MOCK. The `mock_payer` key stays a never-funded, randomly generated key.

---

## 3. MCP: stdio to remote MCP over HTTP with OAuth

### 3.1 Transport

- Use the `agents` SDK `McpAgent` (Streamable HTTP at `/mcp`; one DO per MCP session) with the existing `@modelcontextprotocol/sdk` `McpServer` built by `createMcpServer(...)` in `apps/rental-mcp/src/server.ts`. The tool definitions, schemas and `readOnlyHint`s carry over.
- The **session DO is thin**: it holds the transport session only. Renter state (renterKeys, access tokens, payment journal, policy, mock signing key) lives in `RenterDO`, keyed by `<tenant>/<sub>/<profile>`. A user with two clients, or a reconnecting client, sees the same rentals, as with one `PAYG_MCP_HOME` today.
- Startup work in `main.ts` (`agent.open()`, `journal.read()`, `recoverPending()`, `coordinator.recoverAll()`) runs once in `RenterDO`'s constructor under `blockConcurrencyWhile`, so recovery still finishes before the first tool call.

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
- The local stdio path (`payg.mjs`, `.mcp.json`) stays as it is; remote MCP is an additional entry for clients that need it (ChatGPT, Grok, Claude.ai connectors; see Task 011 Phase 2).

### 3.3 Custody (important)

ADR-A1 puts the MCP, and so the payer key, on the agent side, so that a server never holds a payer's keys. A hosted MCP signs on the server. In MOCK mode the key is an ephemeral, never-funded key, so nothing of value is at risk, but the architecture would contradict ADR-A1 if it were ever extended to live mode. This needs an explicit owner decision (D-2) and, if accepted, a Proposed ADR (ADR-CF2, §9) stating that the hosted MCP is MOCK-only and that live signing never moves to Cloudflare without a new ADR.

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
| `rental-mcp/src/protected-file.ts` (used by `secrets-store.ts`, `payments/journal.ts`, `payments/policy.ts`) | a second implementation of `ProtectedJsonFile` backed by `RenterDO` storage: same interface and error codes; the O_EXCL lock becomes an in-DO mutex plus `transactionSync`; atomic rename becomes one storage write. Selected at bundle time (module alias), so no file under `payments/` changes |
| `main.ts` files | Worker/DO entry points instead of `serve()`, `process.env`, `process.exit` |
| `launch-providers.ts`, `topology.ts`, `payg-up.ts`, `payg.mjs` | not used on Workers; kept for Node |
| `runtime/network-guard.ts` | Workers variant: refuse all URL fetches (§2.2) |
| `dashboard/server.ts` | `node:http` handler becomes a Hono/Workers handler with the same routes and headers; static files via Workers Static Assets |
| `mock-facilitator.ts` | `node:http` server becomes an RPC `WorkerEntrypoint`; ledger in `MockFacilitatorDO` |
| Live runtime, keystore, unlock, `payments/live/*`, CLI tools | **excluded** from every Workers bundle (scanner-enforced) |

### 4.3 Known risk to the "payment core unchanged" rule

`payments/coordinator.ts` uses `os.hostname()` (line 89), `process.pid` and a `pidAlive()` check (lines 303, 368–369, 428, 508) to decide whether a signing claim is orphaned. In workerd, `process.pid` and `process.kill` are not meaningful. Inside one `RenterDO` there is only ever one "process", so a constant pid/host plus "a claim from a previous DO incarnation is orphaned" is the correct semantics. Whether that can be achieved purely through `nodejs_compat` shims (outside `payments/`) or needs a small change inside `payments/` is the main Phase 0 question. If it needs a change, it requires a separate owner approval (D-8). The design does not assume one.

Other compatibility items for Phase 0 (R-1 to R-5, §7): `node:crypto` Ed25519 `createPrivateKey`/`sign`/`verify` and AES-256-GCM `createCipheriv` under `nodejs_compat`; `@algorandfoundation/algokit-utils` (alpha) bundling in workerd; foreign key enforcement in DO SQLite.

---

## 5. Testing strategy and phased rollout

### 5.1 Testing (all local, no deploy)

- **The Node suite stays authoritative.** `npm test` (677 tests at 014A) runs unchanged on every phase. Security tests and GuardedSigner tests are not modified.
- **Workers tests** run in workerd through **Miniflare's programmatic API from `node:test`** (D-9): one Miniflare instance per test file with the service bindings and DO classes of §2.1, in-memory DO storage, the stub IdP. This keeps one test runner. Alternative: `@cloudflare/vitest-pool-workers`.
- **Storage port parity:** the same invariant tests (I1, I3, I8, idempotency, `.changes` races, migrations v1 to v3) run against both `SqlPort` implementations.
- **Topology E2E:** a Workers port of `demo:e2e` (D2 topology: 4 primitives, 2 composites, component-unavailable drill, recovery) running in Miniflare. Crash/restart drills use `abortAllDurableObjects()`/DO reset to replay recovery.
- **Network isolation test:** every Workers entry is exercised with an outbound `fetch` to a public URL and must refuse it; the Gate A2 scanner covers Workers entries.
- **Manual:** `wrangler dev --local` (no login needed), with `WRANGLER_SEND_METRICS=false`. Never `wrangler deploy`, `publish`, `login` or remote bindings.
- **MCP:** an MCP client (SDK Streamable HTTP client) in tests does DCR, PKCE against the stub IdP, and checks that `readonly` tokens see no write tools and that `demo` tokens can complete reserve → activate → operate → release in MOCK.

### 5.2 Phases

| Phase | Scope | Exit criteria | Touches Node behaviour? |
|---|---|---|---|
| **CF-0 Spike** | Throwaway branch: run `rental-domain`, `@x402/*`, algokit, the payment core's crypto and the coordinator claim path in Miniflare | written compatibility report (R-1 to R-5); answer to §4.3 | no |
| **CF-1 Storage port** | `SqlPort` + `_schema` table in `rental-server` and `composite-provider` (Node implementation only) | full Node suite green; no behaviour change | refactor only |
| **CF-2 Primitive on Workers** | `ProviderDO`, `DeviceDO`, `MockFacilitatorDO` (RPC), network router, fetch guard | single-provider lifecycle E2E in Miniflare; parity tests green | no |
| **CF-3 Recursive composites** | `CompositeDO`, alarms reconciler, catalogue discovery | D2 topology E2E + drills in Miniflare | no |
| **CF-4 Remote MCP** | `payg-mcp` with `McpAgent`, `workers-oauth-provider`, stub IdP, `RenterDO`, `ProtectedJsonFile` DO backend | scopes/profiles tests; full MOCK lifecycle through remote MCP; payment core diff = 0 | no |
| **CF-5 Dashboard** | Static Assets + GET API + session auth | port of `dashboard-check` | no |
| **CF-6 Staging deploy** | **Out of scope; needs separate owner authorization** (account, domain, IdP tenant, secrets) | n/a | n/a |

Live mode on Cloudflare is not a phase. It would need Gate E1, a new custody ADR and a new task.

---

## 6. Decisions needed from owner

Each has options and a recommendation. **Owner answer (2026-12-26): accept every recommendation as written.** D-8 stays conditional on the CF-0 report, and D-15 is deferred to a separate gate. These decisions do not by themselves authorize any implementation, deploy or payment-core change; each phase still needs its own task. The ADR-CF drafts in §9 remain **Proposed**.

1. **D-1 Scope of hosting.** (a) Everything: providers, composites, devices, mock facilitator, MCP, dashboard. (b) Only MCP + dashboard on Cloudflare; providers stay local (requires exposing them, contradicts loopback). (c) Only providers on Cloudflare; MCP stays stdio. **Recommendation: (a)**, as a self-contained MOCK "PAYG cloud sandbox"; (b) is the worst option for security.
   - **Decided (owner, 2026-12-26):** (a) host everything on Cloudflare as a self-contained MOCK sandbox.
2. **D-2 Server-side signing vs ADR-A1.** (a) Accept a hosted MCP that signs with an ephemeral, never-funded MOCK key; record ADR-CF2 "hosted MCP is MOCK-only; live signing never on Cloudflare without a new ADR". (b) Hosted MCP is read-only (`rentals:read` only); reserving stays on local stdio. (c) Client-side signing (out of MCP's current model). **Recommendation: (a)** with the hard MOCK-only rule; (b) as a fallback if (a) is unacceptable.
   - **Decided (owner, 2026-12-26):** (a) a hosted MCP may sign only with an ephemeral, never-funded MOCK key, under the MOCK-only rule of ADR-CF2 (the ADR itself stays Proposed).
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
| R-3 | DO SQLite: foreign keys, partial unique indexes, table rebuild migration | run the v1 to v3 migration and invariant tests on the DO `SqlPort` |
| R-4 | Coordinator claim semantics without real pids (§4.3) | coordinator recovery tests in a DO, including a DO reset mid-sign |
| R-5 | Hidden `node:fs`/`node:os` imports pulled into Workers bundles | bundle analysis + scanner rule |
| R-6 | Time frozen within a request | all time via the injected clock; review sleeps in tests |
| R-7 | DO CPU/duration limits on long composite fan-outs | measure the D2 topology E2E; composite budget/timeouts already exist |

---

## 8. Safety declaration for this task

- Documentation only: this file is the only change.
- No deploy, no `wrangler login`/`publish`, no Cloudflare/DNS/firewall changes, no network access except the npm registry (none was needed).
- No wallets, keys or secrets created or handled.
- `apps/rental-mcp/src/payments/`, GuardedSigner and the security tests are unchanged (`git diff main -- apps/rental-mcp/src/payments | wc -l` = 0).
- Existing ADRs are unchanged; §9 contains Proposed drafts only.

---

## 9. Proposed ADR drafts (not accepted)

These follow the format of `docs/decisions/*.md`. They are **Proposed** and are not added to those files until the owner accepts them.

### ADR-CF1 — Durable Objects are the source of truth on Cloudflare
- Status: **Proposed.**
- Decision: each provider, composite, device, mock facilitator and renter is a Durable Object with its own SQLite storage; transactions use `transactionSync` through a `SqlPort` shared with the Node runtime. D1 is not authoritative.
- Evidence: `immediate()` read-decide-write transactions and partial unique indexes (`rental-server/src/db.ts`); D1 has no interactive transactions.

### ADR-CF2 — The hosted MCP is MOCK-only
- Status: **Proposed** (depends on D-2).
- Decision: a Cloudflare-hosted MCP may sign only with an ephemeral, never-funded MOCK key. Live or TestNet signing on Cloudflare requires a new ADR and Gate E1. ADR-A1 remains in force for any live mode.

### ADR-CF3 — No public route to providers; bindings instead of loopback
- Status: **Proposed.**
- Decision: provider, composite, device and facilitator Workers have no routes; they are reachable only via service bindings/RPC. Workers builds accept no settlement URLs and refuse all URL fetches.

### ADR-CF4 — Remote MCP authorization
- Status: **Proposed** (depends on D-6, D-7).
- Decision: `@cloudflare/workers-oauth-provider` (OAuth 2.1, PKCE, DCR, RFC 9728 metadata) with an upstream IdP; scopes `rentals:read`, `rentals:reserve`, `dashboard:read`; tools are registered per scope; renter identity per (tenant, sub, profile). Extends ADR-A3 (which deferred remote MCP with Auth0 to a later phase).
