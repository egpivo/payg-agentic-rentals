# apps/cloudflare: PAYG on Cloudflare Workers (Task 015, CF-2)

Status: **CF-2, local Miniflare only. MOCK only.** No deploy, no `wrangler`, no Cloudflare account,
no remote bindings. Design: `docs/product/task-015-cloudflare-design.md` (§2, §5.2 CF-2). CF-0
evidence: `spikes/cf0/REPORT.md`.

The Node + stdio runtime is still the reference runtime (D-14). This directory adds Workers scripts
for the primitive provider side of the topology. It does not change how the Node runtime behaves.

## Scripts (D-4(b): one script per role)

| Script | Source | DO class (name) | Bindings |
|---|---|---|---|
| `payg-router` | `src/router-worker.ts` | none | `PROVIDER`, `DEVICE` (fetch) |
| `payg-provider` | `src/provider-worker.ts` | `ProviderDO` (`<tenant>/<providerId>`) | `FACILITATOR` (RPC), `INTROSPECT_MASTER` (secret) |
| `payg-device` | `src/device-worker.ts` | `DeviceDO` (`<tenant>/<providerId>`) | `PROVIDER_INTERNAL` (RPC entrypoint `ProviderInternal`), `INTROSPECT_MASTER` |
| `payg-mock-facilitator` | `src/mock-facilitator-worker.ts` | `MockFacilitatorDO` (`<tenant>`) | none |

None of the scripts has a route. The layout is in `src/miniflare-options.ts`; bundles come from
`src/build.ts` (esbuild, as in CF-0).

- **Storage:** `src/do-sql-port.ts` implements the CF-1 `SqlPort` on DO SQLite. `changes` comes
  from `SELECT changes()`, transactions use `transactionSync`, and the schema version lives in
  `_schema`. The unchanged provider code (`RentalService`, `createApp`, migrations v1 to v3) runs
  on it through `wireProviderInstance`.
- **Protocol (D-5(a)):** the rental protocol is HTTP through the router. Introspection, the device
  status read and the facilitator calls (verify, settle, chain lookup) are RPC. `/internal/*` is
  never served over HTTP.
- **Identity (§2.4):** `src/identity.ts` holds the tenant formula, the canonical URLs
  `https://payg.internal/t/<tenant>/{p|d}/<id>`, the DO names and `tenantConfinedFetch`.
- **Guard (§2.2):** `src/fetch-guard.ts` makes every URL fetch fail at module load
  (`NETWORK_REFUSED`). It also refuses settlement URLs (`SETTLEMENT_URL_NOT_ALLOWED`) and
  live/TestNet settings (`LIVE_MODE_NOT_AUTHORIZED`).
- **Secrets (§2.2, §2.3):** each instance's introspection secret is HKDF(`INTROSPECT_MASTER`,
  `<tenant>/<providerId>`). The tests generate a random master on every run. Nothing is
  committed, and `.dev.vars` is git-ignored.

Not in CF-2 (later phases): `CompositeDO`, alarms (reconciler scheduling, idle deletion) and
catalogue discovery are CF-3. `RenterDO`, remote MCP, OAuth, the persistent MOCK key and the D-2
condition tests are CF-4. The dashboard is CF-5.

## Tests (`node:test` + Miniflare, D-9(a))

`npm test` runs these with the rest of the suite:

- `test/cf2-sql-port-parity.test.ts`: the unchanged CF-1 SqlPort contract, run inside workerd
  against `DoSqlPort`, with one fresh DO per case.
- `test/cf2-provider-lifecycle.test.ts`: single-provider lifecycle E2E (reserve, 402, payer
  mismatch, activate, replay, view, device operations, renewal, token rotation, release).
- `test/cf2-isolation.test.ts`: router rules, tenant confinement, cross-tenant state, introspection
  over HTTP refused (also when percent-encoded), wrong secret or foreign master, egress probes,
  MOCK-only refusals.
- `test/cf2-bundle-scan.test.ts`: the non-test bundles contain no live, keystore, unlock,
  coordinator or launcher module and no socket, HTTP or sqlite builtin, and the test routes are
  compiled out.
- `test/cf2-identity.test.ts`: Node unit tests for the identity, secret, guard and topology
  modules.

`test/fixtures/harness-worker.ts` is a test-only Worker. It stands in for the later callers
(`RenterDO`, `CompositeDO`) and is never part of a normal build.
