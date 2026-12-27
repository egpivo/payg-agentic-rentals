# CF-6W: MOCK staging on Cloudflare Workers (`payg-staging` at `payg.egpivo.dev`)

Status: **prepared, not deployed.** This replaces the Node + Cloudflare Tunnel plan of D-15
([`cf6-tunnel-deployment-plan.md`](cf6-tunnel-deployment-plan.md); CF-6a, the host runtime, stays as it is).
The repository now holds the deploy config, a fail-closed preflight and a Miniflare smoke test. Nobody
has run `wrangler login`, `wrangler deploy` or any other command against the Cloudflare account. No DNS,
Access, Worker, tunnel or secret has been created or changed. Payments stay **MOCK**; Gate E1 is not
authorized and nothing here authorizes it. No change to `apps/rental-mcp/src/payments/` or GuardedSigner.

Every step in §5 is run **by the owner** (`egpivo@gmail.com`) on their own machine, in this order.

## 1. What gets deployed

One Worker, **`payg-staging`**, on the custom domain **`payg.egpivo.dev`** (zone `egpivo.dev`), behind a
Cloudflare Access application that allows only `egpivo@gmail.com`.

| Part | What it is | Source |
|---|---|---|
| `ProviderDO`, `DeviceDO` | the four primitive providers and their devices (CF-2) | `apps/cloudflare/src/provider-worker.ts`, `device-worker.ts` |
| `CompositeDO` | the two D2 composites (CF-3) | `composite-worker.ts` |
| `MockFacilitatorDO` | per-tenant MOCK ledger (CF-2/CF-3) | `mock-facilitator-worker.ts` |
| Router + role entrypoints | `Router`, `ProviderEntry`, `ProviderInternal`, `CompositeEntry`, `DeviceEntry`, `MockFacilitator` | re-exported by `src/staging/staging-worker.ts` |
| Read-only front (default export) | dashboard page and static files (CF-5 assets), `/api/*`, `/healthz` | `src/staging/staging-worker.ts` |

**Not deployed:** `payg-mcp` (remote MCP, OAuth, `RenterDO`, `McpSessionDO`, the payment core), the stub IdP,
any KV/D1/R2/queue. The CF-5 OAuth sign-in (`/login`, `/callback`) is replaced by Cloudflare Access.

One script instead of the five CF-2/CF-3 role scripts (D-4(b)): the role entrypoints are the same classes,
and every binding between roles is a **service binding of the script to itself** (`service = "payg-staging"`,
`entrypoint = <role>`). This keeps the tested code paths, and it removes the router ↔ composite binding
cycle, which could not be deployed script by script into an empty account.

### HTTP surface (everything requires Access)

| Path | Method | Answer |
|---|---|---|
| `/`, `/index.html`, `/app.js`, `/present.js`, `/app.css` | GET | the unchanged dashboard files (fixed allow-list) |
| `/api/rentals`, `/api/policy`, `/api/rentals/:id/{composition,payments}` | GET | 200 `{"ok":false,"mode":"MOCK","code":"RENTER_NOT_FOUND",...}`: there is no renter without the remote MCP |
| `/healthz` | GET | each primitive's and composite's catalogue through the router (probe tenant) + mock facilitator; 200 `ok:true` or 503 |
| `/mcp`, `/authorize`, `/token`, `/register`, `/.well-known/oauth-*`, `/login`, `/callback`, anything else | GET | **404** |
| any path | any other method, HEAD included | **405** (`Allow: GET`) |
| any path, Host ≠ `payg.egpivo.dev` | any | 403 `FORBIDDEN_HOST` |
| any path without the Access headers or not an allowed e-mail | any | 403 `ACCESS_REQUIRED` |

Headers: strict CSP (`default-src 'none'`), `nosniff`, `no-referrer`, `DENY` framing, `no-store`, no CORS.
`/healthz` creates DOs for one fixed probe tenant (catalogue reads only: no hold, rental or payment); they
delete themselves after 7 days without a probe (`IDLE_TTL_MS` default).

**Honest limit (Access):** the Worker checks that `Cf-Access-Jwt-Assertion` and
`Cf-Access-Authenticated-User-Email` are present, consistent, unexpired and on `ACCESS_ALLOWED_EMAILS`, but
it does **not verify the JWT signature**: that needs the team's public keys over the network, which the
fetch guard refuses. The guarantee is that the only way to reach the script is the custom domain, which
Access protects (`workers_dev = false`, `preview_urls = false`, no other route). Follow-up F-2 (open question).

### MOCK-only enforcement in the Worker

Every request is refused (503 with a code, no value echoed) unless the env is the reviewed one:
`PAYG_DEPLOY_ENV=staging`, `PAYG_PAYMENT_MODE=mock`, no live/settlement-URL variable (`assertMockOnlyEnv`,
`assertHostedMcpMockOnly`), no remote MCP / OAuth variable (`MCP_ORIGIN`, `OAUTH_KV`, `RENTER_SEAL_SECRET`,
`DASHBOARD_SESSION_SECRET`, ...), no signer-like variable, both secrets present and ≥ 32 characters, an
https `PUBLIC_ORIGIN` and a non-empty allow-list. The fetch guard refuses every URL fetch at module load.

## 2. Deploy config

[`apps/cloudflare/wrangler/staging/wrangler.jsonc`](../../apps/cloudflare/wrangler/staging/wrangler.jsonc),
generated from `apps/cloudflare/src/staging/staging-layout.ts` (`node --import tsx apps/cloudflare/src/generate.ts --write`;
a test fails if the committed file differs). It holds:

- `name = payg-staging`, `main = ../../dist/staging/payg-staging.mjs` (`no_bundle`: wrangler uploads exactly
  the bundle the preflight built and scanned), compatibility date `2026-12-01`, `nodejs_compat`;
- `workers_dev = false`, `preview_urls = false`, `routes = [{ pattern = "payg.egpivo.dev", custom_domain = true }]`;
- Static Assets (`run_worker_first`, `html_handling = none`, `not_found_handling = none`);
- four SQLite DO classes, migration tag `v1`; six self service bindings;
- `vars`: `PAYG_DEPLOY_ENV=staging`, `PAYG_PAYMENT_MODE=mock`, `PUBLIC_ORIGIN=https://payg.egpivo.dev`,
  `ACCESS_ALLOWED_EMAILS=egpivo@gmail.com`; `keep_vars = false` (dashboard-set vars are overwritten);
- `observability.enabled = true` (Workers Logs: the front logs method, status and duration only).

It has **no `account_id`** and **no secret value**. The two Worker secrets, `INTROSPECT_MASTER` and
`COMPOSITE_SEAL_SECRET`, are generated and set by the owner in step O-7 and never written down.

## 3. Preflight: `npm run payg:cf-preflight`

[`apps/cloudflare/src/staging/preflight.ts`](../../apps/cloudflare/src/staging/preflight.ts). It never runs
wrangler, never uses the network or the account and never reads a secret. It checks the deploy config,
the environment of the shell and a `.dev.vars` next to the config if one exists, then **builds the bundle
that `wrangler deploy` uploads** into `apps/cloudflare/dist/staging/` (git-ignored) and scans it. Exit `0`
= pass (writes `dist/staging/preflight.json` with the bundle's sha256); exit `3` = refused, do not deploy;
exit `1` = the check itself failed. One JSON line; no value is ever printed.

| Code | Refused when |
|---|---|
| `CF6W_CONFIG_INVALID` | config missing or not JSON (only full-line `//` comments allowed) |
| `CF6W_LIVE_SETTING` | `PAYG_PAYMENT_MODE` ≠ `mock`, `PAYG_DEPLOY_ENV` ≠ `staging`, a live variable (`PAYG_LIVE_ACK`, `PROVIDER_LIVE_SETTLEMENT`, `PROVIDER_LIVE_ACK`, `PAYG_KEYSTORE*`, `PAYG_UNLOCK_*`, `PAYG_PAYER_ADDRESS`), a Gate E1 ack, a real network name/endpoint in the config, the shell or `.dev.vars` |
| `CF6W_SETTLEMENT_CONFIGURED` | `FACILITATOR_URL`, `ALGOD_URL`, `INDEXER_URL`, `PAYG_*_URL`; any URL in the config other than `PUBLIC_ORIGIN`; a loopback settlement URL in the bundle |
| `CF6W_SIGNER_CONFIGURED` | a variable named like signing material or chain credentials (`*MNEMONIC*`, `*SEED*`, `*PRIVATE_KEY*`, `*SIGNER*`, `*KMD*`, `*WALLET*`, `*PASSPHRASE*`, `*KEYSTORE*`, `ALGOD_TOKEN`, ...) |
| `CF6W_SECRET_IN_CONFIG` | a secret (by name: the two secrets, `*SECRET*`, `*TOKEN*`, `*PASSWORD*`, `*API_KEY*`) given a value in `vars` |
| `CF6W_REMOTE_MCP` | `RenterDO`/`McpSessionDO`, `OAUTH_KV`, an `MCP`/`IDP` binding, `MCP_ORIGIN` and the other CF-4/CF-5 sign-in settings; payg-mcp or OAuth code in the bundle |
| `CF6W_NETWORK_CAPABILITY` | a binding outside this script: another Worker, KV, D1, R2, queues, Hyperdrive, Vectorize, AI, Browser, dispatch, mTLS, e-mail, analytics, secrets store, workflows, tail consumers, `unsafe`, containers, cron triggers, ...; a socket/HTTP builtin imported by the bundle; the fetch guard missing |
| `CF6W_PUBLIC_SURFACE` | `workers_dev` or `preview_urls` not `false`; `route`, named `env`s, or `routes` other than exactly the one custom domain |
| `CF6W_UNREVIEWED_SETTING` | any other key, or any value that differs from the reviewed layout (e.g. a widened Access allow-list, `keep_vars = true`) |
| `CF6W_PAYMENT_CORE_IN_BUNDLE` | any `apps/rental-mcp` module beyond the mock facilitator's signature check (the same set the CF-2 scan allows) |
| `CF6W_TEST_CODE_IN_BUNDLE` | test-only debug code or test files in the bundle |
| `CF6W_BUNDLE_INVALID` | the bundle does not define and export exactly the reviewed DO classes and entrypoints; unexpected asset files |

## 4. Smoke test: `npm run payg:cf-smoke`

[`apps/cloudflare/test/cf6w-staging.test.ts`](../../apps/cloudflare/test/cf6w-staging.test.ts) (also part of
`npm test`). Miniflare runs the deploy config's layout (one script, self service bindings, Static Assets,
in-memory DOs, random secrets per run, every outbound request recorded and refused):

- the committed config is the rendered layout; MOCK vars, no secret value, no account, one custom domain;
- the preflight passes on the real config and bundle and refuses each case of §3 (25 config mutations, the
  shell environment, `.dev.vars`, a non-JSON file, five bundle tamperings), without echoing a value;
- the page and files with an Access identity; 403 without the headers, for another e-mail, an expired or
  inconsistent token; 405 for every non-GET method; Host and Origin checks;
- every remote MCP / OAuth path is 404; the dashboard API answers `RENTER_NOT_FOUND` in the MOCK envelope;
- `/healthz`: all six instances (four primitives, two composites) answer their catalogue through the router,
  and the mock facilitator answers, i.e. the self service bindings and all four DO classes work in one script;
- no outbound request escapes and no secret value appears in any answer;
- ten non-MOCK configurations (live mode, production env, settlement URL, live settlement, keystore,
  `MCP_ORIGIN`, a signer variable, a missing or short secret, an empty allow-list) are refused with 503 on every route.

`wrangler dev` is not a dependency of the repo. To look at it by hand (optional, local only, no login needed):
`npm run payg:cf-preflight`, put two random values for the secrets into a git-ignored
`apps/cloudflare/wrangler/staging/.dev.vars`, then
`WRANGLER_SEND_METRICS=false npx wrangler@4.177.0 dev --local --config apps/cloudflare/wrangler/staging/wrangler.jsonc`.
Requests need `Host: payg.egpivo.dev` and the two Access headers, or they get 403 (by design).

## 5. Owner steps, in order

Prerequisites: this PR merged (or the reviewed commit checked out), Node ≥ 22.13, a clean checkout.
Use one pinned wrangler for every step (`4.177.0` was the npm `latest` when this was written; it is not a
repo dependency). Run from the repository root. Abbreviations used below:

```bash
W="npx --yes wrangler@4.177.0"
CFG=apps/cloudflare/wrangler/staging/wrangler.jsonc
export WRANGLER_SEND_METRICS=false
```

**O-1. Preflight (no account needed).**

```bash
git status --short                 # must be empty
npm ci --no-audit --no-fund
npm run -s payg:cf-preflight; echo "exit $?"      # must print "ok":true and exit 0
```

Any exit other than 0: stop. Do not edit the config to make it pass; a change to the config is a code change
that goes through review (and the generator plus its test).

**O-2. Log in (owner, interactive).** `$W login` opens the browser; approve with the `egpivo@gmail.com`
account. Then `$W whoami` must show that account. If it lists more than one account, set
`export CLOUDFLARE_ACCOUNT_ID=<the egpivo@gmail.com account id>` for the following steps (do not add it to
the config: the preflight refuses an unreviewed config).

**O-3. Look, do not change.** In the Cloudflare dashboard:
- zone `egpivo.dev` → DNS: there is **no** record named `payg` (a custom domain cannot be attached over an
  existing record). Do not touch the apex or any other record.
- Workers & Pages: there is **no** Worker named `payg-staging`. Leave `egpivo-site-react` and every other
  Worker, and the proofmeter tunnel, alone.

**O-4. Dry run.**

```bash
$W deploy --dry-run --config "$CFG" --outdir /tmp/payg-staging-dry-run
```

It must list exactly: Durable Objects `PROVIDER_DO`, `COMPOSITE_DO`, `DEVICE_DO`, `FACILITATOR_DO`; services
`ROUTER`, `PROVIDER`, `COMPOSITE`, `DEVICE`, `PROVIDER_INTERNAL`, `FACILITATOR` (all `payg-staging#<entrypoint>`);
Assets `ASSETS`; the four vars. Nothing else (no KV, no D1, no secrets printed). Upload size is about 2.5 MB
raw, about 0.5 MB gzip.

**O-5. Create the Access application first** (Zero Trust → Access → Applications → Add an application →
Self-hosted). It must exist **before** O-6, so the hostname is never reachable without Access, not even for a
minute.
- Application domain: `payg.egpivo.dev`, path empty (the whole hostname). Session duration 24 h (or shorter).
- Identity: One-time PIN (or the owner's Google login). No other identity provider is needed.
- One policy, action **Allow**, Include → **Emails** → `egpivo@gmail.com`. No other include rule (no
  "Everyone", no e-mail domain, no group), no **Bypass** and no **Service Auth** policy.
- Do not enable "Allow all users" / "Instant Auth" shortcuts that widen the policy.

**O-6. Deploy.**

```bash
npm run -s payg:cf-preflight && $W deploy --config "$CFG"
```

This uploads the bundle, applies DO migration `v1`, and attaches the custom domain `payg.egpivo.dev`, which
creates the hostname's DNS record and certificate in zone `egpivo.dev` (only that one hostname). Until O-7
the Worker answers every request with 503 `WORKER_SECRET_MISSING` (fail closed), behind Access.
Note the version id it prints (rollback, §6).

If the deploy fails on the self service bindings (an error that the service `payg-staging` does not exist),
stop and report it: do not edit the config or deploy the role scripts one by one. (Self service bindings are
covered by the Miniflare smoke test; they have not been tried against the real API, see open questions.)

**O-7. Secrets (generated, never shown, never stored).**

```bash
openssl rand -base64 48 | tr -d '\n' | $W secret put INTROSPECT_MASTER --config "$CFG"
openssl rand -base64 48 | tr -d '\n' | $W secret put COMPOSITE_SEAL_SECRET --config "$CFG"
$W secret list --config "$CFG"     # names only: INTROSPECT_MASTER, COMPOSITE_SEAL_SECRET, nothing else
```

Each `secret put` deploys a new version. Losing them is harmless: put new random values (MOCK state sealed
with the old composite secret becomes unreadable, which only matters for MOCK demo data).

**O-8. Verify.**

```bash
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' https://payg.egpivo.dev/          # 302 to <team>.cloudflareaccess.com
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://payg.egpivo.dev/api/rentals        # 302/403 from Access, never 200
curl -s -o /dev/null -w '%{http_code}\n' https://payg.egpivo.dev/.well-known/oauth-authorization-server   # 302 (Access) — never JSON
dig +short payg.egpivo.dev; dig +short egpivo.dev                                           # apex answer unchanged
```

In a browser, signed in through Access as `egpivo@gmail.com`:
- `https://payg.egpivo.dev/` shows the dashboard page; its panels report `RENTER_NOT_FOUND` (expected: no MCP);
- `https://payg.egpivo.dev/healthz` → `{"ok":true,"mode":"MOCK","env":"staging",...}` with six instances at 200;
- `https://payg.egpivo.dev/api/policy` → `"mode":"MOCK"`, `"code":"RENTER_NOT_FOUND"`;
- `https://payg.egpivo.dev/mcp`, `/authorize`, `/token`, `/register`, `/login` → 404.

With another e-mail address (private window): Access refuses at the login. In the dashboard, Worker
`payg-staging` → Settings → Domains & Routes: only `payg.egpivo.dev`; workers.dev and Preview URLs disabled.
`$W tail payg-staging` while browsing shows only `staging.http` lines with method, status and duration.

Optional (plan O-5): a zone WAF custom rule `(http.host eq "payg.egpivo.dev" and not http.request.method in {"GET"})`
→ Block. The Worker already answers 405.

## 6. Rollback, switch-off and delete

- **Roll back code:** `$W deployments list --config "$CFG"`, then
  `$W rollback <version-id> --config "$CFG" --message "rollback: <reason>"`. A rollback does not undo DO
  migrations or secrets (there is only `v1`).
- **Switch off quickly, keep everything:** Worker `payg-staging` → Settings → Domains & Routes → remove
  `payg.egpivo.dev` (the hostname disappears; the Worker, its DOs and the Access app stay). Re-attach with
  `npm run -s payg:cf-preflight && $W deploy --config "$CFG"`.
- **Delete:** `$W delete --config "$CFG"` (Worker `payg-staging` only). This removes the script, its custom
  domain and that hostname's DNS record, and its Durable Object data (MOCK data only). Then delete the Access
  application for `payg.egpivo.dev`. Check that `dig +short payg.egpivo.dev` is empty and the apex is
  unchanged. Never delete by any other name; nothing else in the account is involved.
- `$W logout` when done, if the machine is shared.

## 7. How far from deploy

Ready in the repo: config, preflight, smoke test, runbook. Left: review and merge of this PR, the owner's
answers to the open questions below (none blocks a first deploy except 1 if an empty dashboard is not
acceptable), then O-1 … O-8, roughly 30 minutes of owner time.

## 8. Open questions (owner)

1. **Empty dashboard.** Without the remote MCP nothing can create a rental, so the dashboard shows
   `RENTER_NOT_FOUND`; `/healthz` is the only live proof the DOs run. Accept for the first staging, or plan a
   separate gate for either the CF-4 remote MCP (OAuth, `RenterDO`, D-2 conditions) or a MOCK demo seeder?
2. **Access JWT signature (F-2).** Accept header checks + "Access is the only route" for now, or add
   signature verification (needs either an allow-listed egress to `<team>.cloudflareaccess.com/cdn-cgi/access/certs`
   or a pinned key that rotates)?
3. **One script with self service bindings** instead of one script per role (D-4(b)) — needs a note in the
   Task 015 design doc / an ADR. Self service bindings are proven in Miniflare, not yet against the real API.
4. **Custom domain in the config** (attached by `wrangler deploy`), which is why Access must come first (O-5
   before O-6). Alternative: no route in the config and attach the domain in the dashboard after deploy.
5. The owner's e-mail is committed in the config and code-side allow-list (it already appears in the plan).
6. Workers Logs (`observability.enabled`) on — method/status/duration only. Keep?
