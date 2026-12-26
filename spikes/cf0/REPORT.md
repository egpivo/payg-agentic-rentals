# Task 015 CF-0 spike report (workerd compatibility)

Status: **throwaway spike, local only.** Miniflare (workerd) in-process; no deploy, no `wrangler login`/`publish`, no Cloudflare account; outbound network refused by the harness (`outboundService` recorded **0** requests in both variants). MOCK only: no wallets, no funded keys. `apps/rental-mcp/src/payments/` is **unchanged**; every shim lives in `spikes/cf0/src/`.

Design under test: `docs/product/task-015-cloudflare-design.md` at `1c5d422` (PR #42).

## How to reproduce

```sh
npm ci                                   # repo root
(cd spikes/cf0 && npm ci)                # pinned dev deps: miniflare 5.20261217.1, esbuild 0.28.2
node --no-warnings --import tsx spikes/cf0/run.mjs   # writes spikes/cf0/results.json
```

`run.mjs` bundles `src/worker.ts` twice with esbuild (`build.mjs`) and runs it in Miniflare with `compatibilityDate: "2026-12-01"`, `compatibilityFlags: ["nodejs_compat"]`, two SQLite-backed Durable Object classes:
- `RenterDO`: the **unchanged** payment core (`PaymentCoordinator`, `GuardedSigner`, `PaymentJournal`, policy HMAC, algokit encoding, `node:crypto` Ed25519), using the repo's own test fixtures (`apps/rental-mcp/test/payment-fixtures.ts`) for the mock submitter/chain.
- `SqlProbeDO`: the **unchanged** `rental-server` `openDb()`/`migrate()` on DO SQLite through a `DatabaseSync`-shaped adapter, plus statement probes copied from the `.changes === 1` call sites.

Bundle-time substitutions (all outside `payments/`):

| Import | Replaced by | Why |
|---|---|---|
| `apps/rental-mcp/src/protected-file.ts` (variant `do`) | `src/do-protected-file.ts`: same exports and `StoreError` codes; the closure runs in `ctx.storage.transactionSync` | design §4.2 |
| `node:sqlite` | `src/do-sqlite-adapter.ts`: `prepare().get/all/run`, `changes` via `SELECT changes()` | design §1.4 |
| (pre-import) | `src/test-seed.ts`: fixed **public** MOCK test seed for the fixtures | see finding F-1 |

Raw evidence: `results.json` (full output of the last run).

## Q1. Do crypto and algokit run under workerd with `nodejs_compat`?

**Yes.** Evidence (`results.json` → `q1_crypto`, `bundle_do`):
- Full payment-core path inside a DO: plan built with algokit → `GuardedSigner` (policy HMAC authorization, Ed25519 sign via `createPrivateKey`/`sign`, signature verification) → journal → mock submitter: `payStatus.state = "confirmed"`, `backendSignatures = 1`, txId `RCNPZASJ…` (deterministic: fixed public test seed and fixed clock).
- `EphemeralMockSigningBackend` (unchanged `runtime/mock-signing.ts`) constructs and derives an Algorand address.
- Composite `SecretBox` (AES-256-GCM, unchanged `composite-provider/src/secrets.ts`): `aesGcmRoundTrip = true`, `aesGcmWrongAadRejected = true`.
- `createHash`, `createHmac`: OK.
- Bundle: 193 input files, 15 of them under `rental-mcp/src/payments/`; external imports only `buffer`, `node:crypto`, `node:fs`, `node:os`, `node:path`, `cloudflare:workers`.

Findings:
- **F-1 Module-scope randomness is forbidden in workerd.** First run failed at startup: `Disallowed operation called within global scope … generating random values` in `ephemeralTestSeed` (test fixtures derive `PAYER` at import time). Production modules have no module-scope randomness (`grep` found only `coordinator.ts:89 const HOST = hostname()`, which is allowed). Rule for CF-2+: no `randomBytes`/`randomUUID`/timers at module scope in any Workers entry.
- **F-2 `payments/index.ts` re-exports `keystore.ts`, `keystore-backend.ts`, `unlock.ts`, `live-evidence.ts`.** They load under `nodejs_compat` (their `node:fs` calls are never executed), but they end up in the bundle. To keep live/keystore code out of Workers bundles (design §4.2, scanner rule) without touching `payments/`, Workers runtime code must import the specific payment modules it needs, not `payments/index.ts`.

## Q2. `SqlPort` semantics on DO SQLite

**The unchanged `openDb()` fails; with a thin port (PRAGMA mapping + `transactionSync` + `SELECT changes()`), the unchanged schema, migrations and statements behave exactly like Node.** Evidence (`q2_*`):

| Probe | DO SQLite result |
|---|---|
| unchanged `openDb()` | fails on the first statement: `PRAGMA journal_mode = WAL` → `not authorized: SQLITE_AUTH` |
| `PRAGMA user_version` (read) | `SQLITE_AUTH` → must become a `_schema` table (design §1.5) |
| `PRAGMA table_info(payment_events)` | allowed (23 rows) |
| `PRAGMA foreign_keys` | `1`: FKs enforced; orphan insert → `FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)` |
| `BEGIN IMMEDIATE` via `exec` | refused: "To execute a transaction, please use the state.storage.transaction() or state.storage.transactionSync() APIs …" |
| `transactionSync` with a throw | rolled back (`amount` still `"1"`) |
| `openDb()` with mapping (Node-only PRAGMAs skipped, `user_version` ↔ `_schema`) on an empty DO | **OK**: SCHEMA_V1, v2 `ALTER TABLE ADD COLUMN`, v3 rebuild incl. `DROP TABLE payment_events` + `RENAME` |
| same, on a v1 DB with rows | **OK**: row kept, `payment_payload` blanked (v2), `evidence_source='mock'` accepted (v3), indexes `one_live_activation`, `one_live_renewal_payment` recreated, version 3 |
| I1 partial unique index | enforced: `UNIQUE constraint failed: rentals.resource_id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)` |
| unique-violation text | contains `UNIQUE constraint failed`, so `isUniqueViolation()` (`db.ts:220-222`) works unchanged |

`.changes` (the `=== 1` checks):

| Statement (call site) | `cursor.rowsWritten` | `SELECT changes()` | Node `node:sqlite` `.changes` |
|---|---|---|---|
| activation claim `UPDATE rentals … WHERE state='HELD'` (`service.ts:759-761`) | **2** | 1 | 1 |
| same again (no match) | 0 | 0 | 0 |
| token rotation `UPDATE access_tokens …` (`service.ts:973-975`) | **2** | 1 | 1 |
| token rotation, no match | 0 | 0 | 0 |
| `INSERT OR IGNORE INTO accounting_entries` new (`store.ts:593-599`) | **3** | 1 | 1 |
| same, ignored duplicate | **1** | 0 | 0 |

**Confirmed (review M-2): `rowsWritten` counts index rows and must not be used.** With it, every activation would return `PAYMENT_IN_PROGRESS` (2 ≠ 1), every token rotation would fall into the insert path, and an ignored accounting duplicate would be reported as inserted (1 = 1). `SELECT changes()` matches Node in every case.

## Q3. `process.pid`, `os.hostname()`, `pidAlive` with two sessions on one RenterDO

Values under `nodejs_compat` (`q1_env`, `q3_*`):
- `process.pid` = **1** (number) in every instance, before and after a reset; it is writable (a shim could set a per-instance value).
- `os.hostname()` = **`"localhost"`**.
- `process.kill(pid, 0)` throws `ERR_METHOD_NOT_IMPLEMENTED` for every pid, so `pidAlive()` (`coordinator.ts:90-96`, catches and checks `EPERM`) returns **false**.
- These satisfy `SigningClaim` (`pid: z.number().int()`, `host: z.string()`), so the journal writes claims unchanged: `{"pid":1,"host":"localhost","status":"signing"}`.

Scenarios:
- **Two sessions, one RenterDO, one coordinator, same paymentId concurrently** → both `confirmed` with the **same txId**, one journal record (the coordinator's in-process `once()` dedupes).
- **Crash mid-sign, then DO reset** (`ctx.abort()`; new instanceId, pid still 1) → the claim survives in DO storage; `recoverAll()` returns `[]` (it only handles `signed/submitted/unknown`), and `pay()` returns **`SIGNING_CLAIM_UNRESOLVED`** ("explicit owner resolution is required"). This is the same outcome as Node after a process crash (new pid, old pid dead → orphaned → owner resolution). Fail-closed, no re-sign.
- **B-1 hazard check: a second coordinator in the same DO** while the first is mid-sign → **`SIGNING_CLAIM_UNRESOLVED`** (non-retryable) instead of Node's `SIGNING_IN_PROGRESS` (retryable), because both share pid 1 and `pidAlive` is always false. Still fail-closed (no double signature), but the code is wrong for that case. This confirms the design's single-coordinator invariant (design §3.1): one `RenterDO` = one coordinator.

## Q4. DO eviction followed by renew: does `PAYER_MISMATCH` happen?

**With the ephemeral key, yes: the rental can no longer be paid after an eviction. With the persisted sealed key, renew succeeds.** Evidence (`q4_*`):
- Key across `ctx.abort()`: `ephemeralChanged = true`, `persistentStable = true` (sealed seed in DO SQLite, AES-256-GCM via the unchanged `SecretBox`).
- End to end in workerd ("reserve" stores the payer, DO reset, "renew" pays for that stored payer through the unchanged coordinator + `GuardedSigner`):
  - ephemeral: reserved payer `TDMIN…`, backend after reset `24ZVW…` → **`SIGNING_OUTCOME_UNKNOWN`** ("a signature may exist. Owner resolution is required; it will not be signed again"): the guarded signer rejects a signature that does not verify for the payer, and the payment is stuck.
  - persistent: reserved payer = backend address `7KYPF…` → **`confirmed`**.
- Provider side: if the MCP instead builds the intent with its new address (the real `mock-runtime.ts` path: the runtime payer is the backend address), the provider refuses it: existing test `apps/rental-server/test/payments.test.ts` "payer mismatch: 409, no verify, no settle, rental stays HELD" asserts `PAYER_MISMATCH`; run here: `# tests 25 # pass 25 # fail 0`.

This supports the D-2 re-confirmation request in the design (§3.4).

## D-8 recommendation

**Shims outside `payments/` are enough (D-8(a): go).** Nothing in `payments/` had to change:
- the coordinator's pid/host/`pidAlive` logic works unchanged with workerd's values (pid 1, `localhost`, kill not implemented) **under the single-coordinator invariant**; no pid shim is needed;
- storage is replaced underneath the payment core by aliasing `protected-file.ts` (outside `payments/`). The unchanged file store does not work on workerd's virtual `node:fs` (variant `fs`: `PERSISTENCE_FAILED … (SECRETS_INSECURE)`, the owner/mode checks fail);
- the alias must resolve storage **per `dir`** (registry keyed by the renter's home), not via a module global: several DO instances can share one isolate, and `payments/journal.ts` constructs `ProtectedJsonFile(dir, …)` itself.

Caveats to carry into CF-1/CF-4:
1. Enforce one coordinator per renter identity (design §3.1). A second coordinator in the same isolate gets the wrong (non-retryable) code.
2. Stuck claims need owner resolution, which the hosted MCP does not offer; the sandbox remedy is `reset` (design §3.5).
3. Import specific payment modules, not `payments/index.ts`, to keep keystore/unlock out of Workers bundles (F-2).
4. No module-scope randomness in Workers entries (F-1).
5. `SqlPort`: skip `journal_mode`/`busy_timeout`/`foreign_keys` PRAGMAs, `user_version` → `_schema`, `immediate()` → `transactionSync`, `changes` → `SELECT changes()`.

## Tooling notes

- `miniflare@5` changed its constructor options (top-level `config` schema). The spike uses the exported `convertV4MiniflareOptions()` to keep the documented v4 option shape. CF-2+ should pin and follow one API.
- `wrangler` was not needed (esbuild + Miniflare only), so `wrangler dev --local` was not exercised.
