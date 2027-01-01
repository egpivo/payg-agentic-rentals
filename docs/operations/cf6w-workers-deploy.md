# CF-6W: MOCK staging on Cloudflare Workers (`payg-staging` at `payg.egpivo.dev`)

Status: **prepared, not deployed.** This replaces the Node + Cloudflare Tunnel plan of D-15
([`cf6-tunnel-deployment-plan.md`](cf6-tunnel-deployment-plan.md); CF-6a, the host runtime, stays as it is).
The repository now holds the deploy config, a fail-closed preflight and a Miniflare smoke test. Nobody
has run `wrangler login`, `wrangler deploy` or any other command against the Cloudflare account. No DNS,
Access, Worker, tunnel or secret has been created or changed. Payments stay **MOCK**; Gate E1 is not
authorized and nothing here authorizes it. No change to `apps/rental-mcp/src/payments/` or GuardedSigner.

**Update (demo renter).** The owner deployed #56 (commit `7986a7b`) as version `aee2fba4`; its dashboard
showed `RENTER_NOT_FOUND` (open question 1). This revision adds a MOCK-only demo renter (`DemoRenterDO`,
§1.1) so that the dashboard shows rentals. It is still MOCK only, read only over HTTP, with no remote MCP and
no OAuth. The owner's redeploy steps are in §5.1. Nothing in this revision was deployed by anyone but the owner.

**Update (public read-only mode, Task A).** Var `PAYG_PUBLIC_READONLY` (default off in code, `"1"` in the
reviewed config) makes the front skip only its Access-header check, so the dashboard can be opened without
signing in once the owner removes Access. Everything else is unchanged. Owner steps: §5.2.

Every step in §5 is run **by the owner** (`egpivo@gmail.com`) on their own machine, in this order.

## 1. What gets deployed

One Worker, **`payg-staging`**, on the custom domain **`payg.egpivo.dev`** (zone `egpivo.dev`), behind a
Cloudflare Access application that allows only `egpivo@gmail.com`.

| Part | What it is | Source |
|---|---|---|
| `ProviderDO`, `DeviceDO` | the four primitive providers and their devices (CF-2) | `apps/cloudflare/src/provider-worker.ts`, `device-worker.ts` |
| `CompositeDO` | the two D2 composites (CF-3) | `composite-worker.ts` |
| `MockFacilitatorDO` | per-tenant MOCK ledger (CF-2/CF-3) | `mock-facilitator-worker.ts` |
| `DemoRenterDO` | the MOCK demo renter that the dashboard API reads (§1.1) | `src/staging/demo-seed.ts` |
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
| `/` (landing), `/landing.css`, `/dashboard`, `/evidence` (302) | GET | Task 016 landing page, dashboard and evidence redirect |
| `/pitch`, `/pitch.js`, `/pitch.css`, `/payg-pitch-deck.pdf`, `/slide-1.png` … `/slide-7.png` | GET | interactive pitch deck (HTML slides; vanilla ES module and stylesheet from self), the deck PDF (`Content-Disposition: attachment`) and its slide images, rendered from `docs/submission/deck/` |
| `/favicon.ico`, `/favicon-16.png`, `/favicon-32.png`, `/apple-touch-icon.png`, `/icon-512.png`, `/og-image.png` | GET | brand icons and the 1200x630 Open Graph image |
| `/api/rentals`, `/api/policy`, `/api/rentals/:id/{composition,payments}` | GET | `PAYG_DEMO_DATA=1` (the reviewed config): the MOCK demo renter's data, same envelope and shapes as the MCP dashboard (`{"ok":true,"mode":"MOCK","data":...}`). `PAYG_DEMO_DATA` unset or `0`: 200 `{"ok":false,"mode":"MOCK","code":"RENTER_NOT_FOUND",...}` |
| `/healthz` | GET | each primitive's and composite's catalogue through the router (probe tenant) + mock facilitator; 200 `ok:true` or 503 |
| `/mcp`, `/authorize`, `/token`, `/register`, `/.well-known/oauth-*`, `/login`, `/callback`, anything else | GET | **404** |
| any path | any other method, HEAD included | **405** (`Allow: GET`) |
| any path, Host ≠ `payg.egpivo.dev` | any | 403 `FORBIDDEN_HOST` |
| any path without the Access headers or not an allowed e-mail | any | 403 `ACCESS_REQUIRED` — only with `PAYG_PUBLIC_READONLY` unset or `0`; with `1` this check is skipped (§5.2) |

Headers: strict CSP (`default-src 'none'`), `nosniff`, `no-referrer`, `DENY` framing, `no-store`, no CORS.
`/healthz` creates DOs for one fixed probe tenant (catalogue reads only: no hold, rental or payment); they
delete themselves after 7 days without a probe (`IDLE_TTL_MS` default).

**Honest limit (Access):** the Worker checks that `Cf-Access-Jwt-Assertion` and
`Cf-Access-Authenticated-User-Email` are present, consistent, unexpired and on `ACCESS_ALLOWED_EMAILS`, but
it does **not verify the JWT signature**: that needs the team's public keys over the network, which the
fetch guard refuses. The guarantee is that the only way to reach the script is the custom domain, which
Access protects (`workers_dev = false`, `preview_urls = false`, no other route). Follow-up F-2 (open question).

### 1.1 The MOCK demo renter (`PAYG_DEMO_DATA=1`)

Without the remote MCP nothing can create a rental. `DemoRenterDO` acts as one MOCK customer: it uses the
ordinary rental protocol of the providers already in this script, through the `ROUTER` self binding, as one
fixed demo tenant (not `/healthz`'s tenant, and never an Access identity's). Its plan, in order (the
resources are exclusive and the campaign needs every primitive):

1. `ads-provider/ad-slot-01`: reserve, then cancel the unpaid hold (`EXPIRED`, category `ended`);
2. `venue-provider/room-01`: reserve, pay, activate, use (`unlock`, `status_check` on the device), release (`ENDED`);
3. `media-campaign/campaign-01`, the rental of rentals: reserve, pay, activate. CompositeDO A rents B
   (`event-production`) and `ads`; B rents venue, av and livestream, each paid in MOCK. Then it uses all four
   operations through A and B, and leaves the rental `ACTIVE` until its 180 s rental period ends.

- **Trigger: lazy, no write route.** The first `/api/*` read on an empty DO stores the plan and arms the DO's
  own alarm, and the alarm runs the plan. The read answers at once, with `data.demo.status = "seeding"` and
  whatever exists so far. In Miniflare the plan finishes about 0.5 s after the first read. The DO has no
  `fetch` handler. Its only RPC method, `read`, is called only by the GET-only front, so every non-GET is
  still 405. There is no cron trigger (the preflight still refuses `triggers`). `/healthz` and the static
  files never seed.
- **Idempotent.** One DO (`demo`). Each step is saved before the next one. Reservations carry an
  `idempotencyKey` and their own renterKey. A signed payment is stored before it is presented and is
  re-presented as is, never signed again. A token lost with a response is recovered with the token-rotation
  route. A failed run is retried by the alarm (5 runs, 15 s × run backoff). A lost unpaid hold gets a new
  reservation (3 tries per step). A finished plan never runs again. It restarts only if every provider has
  forgotten the demo rentals (idle deletion after 7 days without dashboard reads).
- **Payments.** The stock x402 client with the DO's own never-funded MOCK key (the composite's
  `WorkersMockComponentPayer`), verified and settled only by `MockFacilitatorDO`. No payer-side payment core,
  coordinator, journal or GuardedSigner. The dashboard's "customer" payment rows come from the DO's own
  step records; the "provider" rows are what the provider reports now.
- **At rest.** The whole state (renterKeys, tokens, signed payments, the MOCK key) is one AES-256-GCM sealed row,
  keyed by HKDF(`COMPOSITE_SEAL_SECRET`, `payg/cf6w/demo-renter/v1`, tenant). If it cannot be opened (the
  secret was rotated), it is dropped and the plan runs again. No answer contains a renterKey, token, signed
  payment or key (smoke-tested).
- **Fail closed.** `PAYG_DEMO_DATA` must be `1`, `0` or unset (anything else is 503 `STAGING_CONFIG_INVALID`).
  `PAYG_DEMO_DATA=1` with `PAYG_PAYMENT_MODE` ≠ `mock` or `PAYG_DEPLOY_ENV` ≠ `staging` is 503
  `DEMO_DATA_NOT_MOCK` on every route. The DO repeats the whole check in its constructor and refuses every
  call, storing and seeding nothing. The name avoids `SEED`, which the signer-variable refusal matches.

### MOCK-only enforcement in the Worker

Every request is refused (503 with a code, no value echoed) unless the env is the reviewed one:
`PAYG_DEPLOY_ENV=staging`, `PAYG_PAYMENT_MODE=mock`, no live/settlement-URL variable (`assertMockOnlyEnv`,
`assertHostedMcpMockOnly`), no remote MCP / OAuth variable (`MCP_ORIGIN`, `OAUTH_KV`, `RENTER_SEAL_SECRET`,
`DASHBOARD_SESSION_SECRET`, ...), no signer-like variable, both secrets present and ≥ 32 characters, an
https `PUBLIC_ORIGIN`, a non-empty allow-list, and `PAYG_DEMO_DATA` only in MOCK staging (§1.1). The fetch guard refuses every URL fetch at module load.

## 2. Deploy config

[`apps/cloudflare/wrangler/staging/wrangler.jsonc`](../../apps/cloudflare/wrangler/staging/wrangler.jsonc),
generated from `apps/cloudflare/src/staging/staging-layout.ts` (`node --import tsx apps/cloudflare/src/generate.ts --write`;
a test fails if the committed file differs). It holds:

- `name = payg-staging`, `main = ../../dist/staging/payg-staging.mjs` (`no_bundle`: wrangler uploads exactly
  the bundle the preflight built and scanned), compatibility date `2026-12-01`, `nodejs_compat`;
- `workers_dev = false`, `preview_urls = false`, `routes = [{ pattern = "payg.egpivo.dev", custom_domain = true }]`;
- Static Assets (`run_worker_first`, `html_handling = none`, `not_found_handling = none`);
- five SQLite DO classes: migration `v1` (the four of the first deploy, unchanged) and `v2` (`DemoRenterDO`);
  six self service bindings;
- `vars`: `PAYG_DEPLOY_ENV=staging`, `PAYG_PAYMENT_MODE=mock`, `PUBLIC_ORIGIN=https://payg.egpivo.dev`,
  `ACCESS_ALLOWED_EMAILS=egpivo@gmail.com`, `PAYG_DEMO_DATA=1`; `keep_vars = false` (dashboard-set vars are overwritten);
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
| `CF6W_DEMO_DATA_NOT_MOCK` | `PAYG_DEMO_DATA` set with `PAYG_PAYMENT_MODE` ≠ `mock` or `PAYG_DEPLOY_ENV` ≠ `staging` in the config, or with a non-mock `PAYG_PAYMENT_MODE` in the shell or `.dev.vars`; a value other than `1`/`0` |

## 4. Smoke test: `npm run payg:cf-smoke`

[`apps/cloudflare/test/cf6w-staging.test.ts`](../../apps/cloudflare/test/cf6w-staging.test.ts) (also part of
`npm test`). Miniflare runs the deploy config's layout (one script, self service bindings, Static Assets,
in-memory DOs, random secrets per run, every outbound request recorded and refused):

- the committed config is the rendered layout; MOCK vars, no secret value, no account, one custom domain;
- the preflight passes on the real config and bundle and refuses each case of §3 (30 config mutations, the
  shell environment, `.dev.vars`, a non-JSON file, five bundle tamperings), without echoing a value;
- the page and files with an Access identity; 403 without the headers, for another e-mail, an expired or
  inconsistent token; 405 for every non-GET method; Host and Origin checks;
- every remote MCP / OAuth path is 404;
- the demo renter (§1.1): the first API read seeds it; `/api/rentals` lists the three rentals (`EXPIRED`,
  `ENDED`, `ACTIVE`); the campaign's composition has four ACTIVE leaves under A and B; the paid rentals'
  payments are confirmed MOCK settlements that match the provider's records; later reads never seed again;
  unknown ids and bad queries are refused; non-GET is still 405. On a fresh instance, `/healthz` and the
  static files do not seed, the first read answers `seeding` with no items, and the alarm finishes the plan;
- with `PAYG_DEMO_DATA=0` the dashboard API answers `RENTER_NOT_FOUND` in the MOCK envelope;
- `/healthz`: all six instances (four primitives, two composites) answer their catalogue through the router,
  and the mock facilitator answers, i.e. the self service bindings and all four DO classes work in one script;
- no outbound request escapes and no secret value appears in any answer;
- thirteen non-MOCK configurations (live mode and production env, each with demo data on and off; settlement URL, live
  settlement, keystore, `MCP_ORIGIN`, a signer variable, a missing or short secret, an empty allow-list, an
  unreviewed `PAYG_DEMO_DATA`) are refused with 503 on every route.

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

It must list exactly: Durable Objects `PROVIDER_DO`, `COMPOSITE_DO`, `DEVICE_DO`, `FACILITATOR_DO`, `DEMO_RENTER`;
services `ROUTER`, `PROVIDER`, `COMPOSITE`, `DEVICE`, `PROVIDER_INTERNAL`, `FACILITATOR` (all
`payg-staging#<entrypoint>`); Assets `ASSETS`; the six vars. Nothing else (no KV, no D1, no secrets printed). Upload size is about 2.5 MB
raw, about 0.5 MB gzip.

**O-5. Create the Access application first** (Zero Trust → Access → Applications → Add an application →
Self-hosted). It must exist **before** O-6, so the hostname is never reachable without Access, not even for a
minute.
- Application domain: `payg.egpivo.dev`, path empty (the whole hostname). Session duration 24 h (or shorter).
- Identity: One-time PIN (or the owner's Google login). No other identity provider is needed.
- One policy, action **Allow**, Include → **Emails** → `egpivo@gmail.com`. No other include rule (no
  "Everyone", no e-mail domain, no group), no **Bypass** and no **Service Auth** policy (the public
  read-only mode of §5.2 adds a Bypass later, by owner decision).
- Do not enable "Allow all users" / "Instant Auth" shortcuts that widen the policy.

**O-6. Deploy.**

```bash
npm run -s payg:cf-preflight && $W deploy --config "$CFG"
```

This uploads the bundle, applies DO migrations `v1` and `v2`, and attaches the custom domain `payg.egpivo.dev`, which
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
- `https://payg.egpivo.dev/` shows the dashboard page with the MOCK demo renter's rentals (§1.1; the first load
  may show none while `seeding`, reload after a few seconds);
- `https://payg.egpivo.dev/healthz` → `{"ok":true,"mode":"MOCK","env":"staging",...}` with six instances at 200;
- `https://payg.egpivo.dev/api/rentals` → `"ok":true,"mode":"MOCK"`, `data.demo.status` `"done"`, three items;
- `https://payg.egpivo.dev/api/policy` → `"ok":true,"mode":"MOCK"`, `"paymentsAllowed":false`;
- `https://payg.egpivo.dev/mcp`, `/authorize`, `/token`, `/register`, `/login` → 404.

With another e-mail address (private window): Access refuses at the login. In the dashboard, Worker
`payg-staging` → Settings → Domains & Routes: only `payg.egpivo.dev`; workers.dev and Preview URLs disabled.
`$W tail payg-staging` while browsing shows only `staging.http` lines with method, status and duration.

Optional (plan O-5): a zone WAF custom rule `(http.host eq "payg.egpivo.dev" and not http.request.method in {"GET"})`
→ Block. The Worker already answers 405.

## 5.1 Redeploy with the demo renter (owner, after this PR is merged)

The Worker `payg-staging` (version `aee2fba4`), its Access application and its two secrets already exist. The
redeploy only uploads the new bundle, adds DO class `DemoRenterDO` (migration `v2`) and the var
`PAYG_DEMO_DATA=1`. It does not touch DNS, Access or the secrets. From a clean checkout of the merged commit:

```bash
W="npx --yes wrangler@4.177.0"
CFG=apps/cloudflare/wrangler/staging/wrangler.jsonc
export WRANGLER_SEND_METRICS=false
git status --short                                   # must be empty
npm ci --no-audit --no-fund
npm run -s payg:cf-preflight; echo "exit $?"         # must print "ok":true and exit 0
$W whoami                                            # the egpivo@gmail.com account
$W deploy --dry-run --config "$CFG" --outdir /tmp/payg-staging-dry-run   # adds DEMO_RENTER and PAYG_DEMO_DATA, nothing else
npm run -s payg:cf-preflight && $W deploy --config "$CFG"               # note the new version id
```

Then verify as in O-8. In a browser behind Access, open `https://payg.egpivo.dev/` and reload after a few
seconds: the dashboard lists three MOCK rentals. `$W tail payg-staging` shows `demo.seed_started` and
`demo.seed_done` once, and no `demo.seed_retry`. Then `$W secret list --config "$CFG"` must still show only
the two secret names.

**Switch the demo renter off** without removing data: a reviewed change that sets `PAYG_DEMO_DATA` to `0` in
`staging-layout.ts` (regenerate the config), then the same preflight + deploy. The API goes back to
`RENTER_NOT_FOUND`. The demo DOs stay until idle deletion (providers) or a Worker delete.

## 5.2 Public read-only mode (owner decision, Task A)

**What the switch does.** With `PAYG_PUBLIC_READONLY=1` the Worker skips **only** its Access-header check
(`accessAllowed` in `staging-worker.ts`). Everything else stays exactly as in §1: GET only (every other
method, HEAD included, 405), Host must be `payg.egpivo.dev` and a cross-origin `Origin` is refused (403),
the MOCK-only refusal (503), 404 for `/mcp`, OAuth paths and every unknown path, the same security headers,
no CORS header. Unset or `0` (the code default): the Access headers are required, as before. Any other value
refuses every request (503 `STAGING_CONFIG_INVALID`); the preflight refuses it too.

**What becomes public once Access is removed.** Anyone can GET the dashboard page and files, `/api/rentals`,
`/api/rentals/:id/{composition,payments}`, `/api/policy` and `/healthz`. Be aware:
- the answers are the MOCK demo renter's data **as the owner sees it**, including MOCK rental ids, request
  ids, payment ids and mock txIds (no secret, key, token, renterKey or signed payment is ever returned:
  §4 smoke test);
- a GET of `/api/*` is not side-effect free: on an empty demo renter the first read seeds it (MOCK rentals,
  §1.1), and every `/api/*` and `/healthz` read goes through the providers, which record their last activity
  (so frequent public reads keep the MOCK DOs from idling out). No route reserves, pays, activates or
  releases anything on request;
- the Worker's request logs keep method, status and duration only.

**Owner steps** (after this PR is merged):

1. **Redeploy** exactly as in §5.1 (preflight, dry run, deploy). The dry run adds only the var
   `PAYG_PUBLIC_READONLY`; no binding, DO, migration, secret or route change. Access is still in front, so
   nothing is public yet. Check in the browser as the owner that `https://payg.egpivo.dev/` works.
2. **Rate limit first** (Security → WAF → Rate limiting rules → Create rule, zone `egpivo.dev`):
   - name `payg-staging public`; expression `(http.host eq "payg.egpivo.dev")`;
   - characteristics: IP; **60 requests per 10 seconds** (an open dashboard tab polls about 8 per 10 s);
   - action **Block** for 10 seconds (Free-plan values are fine).

   Also add the custom rule from O-8 if it is not there yet:
   `(http.host eq "payg.egpivo.dev" and not http.request.method in {"GET"})` → Block.
3. **Remove Access for this hostname only** (Zero Trust → Access → Applications → the application for
   `payg.egpivo.dev`). Recommended, because it is exactly reversible: **add a policy** to that application,
   action **Bypass**, Include → **Everyone**, and keep the existing Allow policy for `egpivo@gmail.com`.
   (Alternative: delete the application.) Do not change any other Access application or anything else in
   the zone; no DNS change.
4. **Verify** from a machine that is not signed in:

   ```bash
   H=https://payg.egpivo.dev
   curl -s -o /dev/null -w '%{http_code}\n' $H/                                    # 200
   curl -s $H/api/rentals | head -c 200; echo                                      # {"ok":true,"mode":"MOCK",...
   curl -s -o /dev/null -w '%{http_code}\n' -X POST $H/api/rentals                 # 403 (WAF) or 405 (Worker), never 200
   curl -s -o /dev/null -w '%{http_code}\n' -I $H/                                 # 405
   curl -s -o /dev/null -w '%{http_code}\n' $H/mcp                                 # 404
   curl -s -o /dev/null -w '%{http_code}\n' -H 'Origin: https://evil.example' $H/api/policy   # 403
   curl -sI $H/ | grep -i -E 'access-control|content-security-policy|x-frame'      # CSP and DENY; no access-control-*
   ```

**Turn public mode off:** first put Access back (delete the Bypass policy, or recreate the application as in
O-5): the site is owner-only again on the next request. Then, if wanted, a reviewed change setting
`PAYG_PUBLIC_READONLY` to `"0"` in `staging-layout.ts` (regenerate the config) and the §5.1 preflight +
deploy, so the Worker requires the Access headers again as well.

## 5.3 Deploy from GitHub Actions (`Deploy payg-staging`, owner-approved)

[`.github/workflows/deploy.yml`](../../.github/workflows/deploy.yml) runs the same steps as §5.1 on a GitHub
runner, so the owner can deploy without a local checkout. It is **manual only** (`workflow_dispatch`, no deploy
on push) and every run waits for the owner's approval in the `production` environment.

**What a run does, in order:** check out the `ref` input (default `main`); Node `22.x` as in `ci.yml`;
`npm ci`; `npm run -s payg:cf-preflight`, failing unless its JSON says `"ok":true` with `"refusals":[]`, and
printing the bundle sha256; `npx --yes wrangler@4.177.0 deploy --config apps/cloudflare/wrangler/staging/wrangler.jsonc`
with the two Cloudflare secrets as env **on that step only**; an **advisory** smoke check of
`https://payg.egpivo.dev` (`/` 200, `/pitch` 200, `/api/rentals` 200 with `"mode":"MOCK"`, `/mcp` 404, `POST /`
403 or 405, each retried for up to a minute while the new version propagates, except an unexpected 403); a job
summary with the git SHA, the bundle sha256, the new Worker version id and the advisory smoke result.
Only the preflight and `wrangler deploy` can fail the run. `permissions: contents: read`; one run at a time
(`concurrency: deploy-payg-staging`, a queued run waits, a running one is never cancelled).

**Smoke check: advisory on the runner, authoritative from Orca.** The zone's WAF / bot protection answers
requests from GitHub's data-center IPs with 403 (first run, 53137288864: deploy succeeded, every smoke request
got 403). By owner decision (2027-01-01) the WAF stays as it is, and the runner's smoke step only emits
`::warning::` annotations and always exits 0; the job summary says so. The **authoritative smoke check runs from
Orca after each deploy**, with the same five expectations:

```bash
H=https://payg.egpivo.dev
curl -s -o /dev/null -w '%{http_code}\n' $H/                      # 200
curl -s -o /dev/null -w '%{http_code}\n' $H/pitch                 # 200
curl -s $H/api/rentals | grep -o '"mode":"MOCK"'                  # "mode":"MOCK" (status 200)
curl -s -o /dev/null -w '%{http_code}\n' $H/mcp                   # 404
curl -s -o /dev/null -w '%{http_code}\n' -X POST $H/              # 403 or 405
```

If that check fails, roll back (below) and report it; a green Actions run alone does not prove the site is up.

**What it never does:** no DNS, Access or WAF change, no `wrangler secret` (the Worker secrets
`INTROSPECT_MASTER` and `COMPOSITE_SEAL_SECRET` stay as the owner set them in O-7), no other Worker, no
payment-core change. It deploys only `payg-staging`, in MOCK mode, and only what the preflight passed (the
preflight refuses a non-MOCK config). It never prints the token or the account ID (both are GitHub secrets,
so the runner masks them in logs).

### One-time setup (owner)

1. **Scoped API token** (Cloudflare dashboard → My Profile → API Tokens → Create Token → template **Edit
   Cloudflare Workers**):
   - Account Resources: **Include → the `egpivo@gmail.com` account** only;
   - Zone Resources: **Include → Specific zone → `egpivo.dev`** only (not "All zones");
   - optionally remove the template's permissions this Worker does not use (Workers KV Storage, Workers R2
     Storage, Workers Tail); keep Workers Scripts: Edit and Workers Routes: Edit;
   - set an **expiry date** (ops-checklist §1), no other token is needed. Copy the value once; it is not shown again.
2. **Account ID:** dashboard → Workers & Pages → right-hand column "Account ID".
3. **Create the environment** (GitHub → repository Settings → Environments → New environment →
   `production`):
   - **Required reviewers:** add yourself (`egpivo`); tick "Prevent self-review" only if another reviewer exists
     (otherwise you could not approve your own runs);
   - Deployment branches and tags: **Selected branches and tags → `main`** (recommended, so only the workflow
     file on `main` can use the secrets);
   - **Environment secrets:** `CLOUDFLARE_API_TOKEN` (the token from step 1) and `CLOUDFLARE_ACCOUNT_ID`.
     Put them in the environment, **not** as repository secrets, so no other workflow can read them.

Until the environment has both secrets the deploy step fails at once with a clear error; nothing is deployed.

### Trigger

```bash
gh workflow run "Deploy payg-staging" --ref main                 # deploys main
gh workflow run "Deploy payg-staging" --ref main -f ref=<sha>    # deploys another commit/tag with the workflow from main
gh run list --workflow "Deploy payg-staging" --limit 3
```

Or Actions → **Deploy payg-staging** → Run workflow. `--ref main` picks the workflow file (and, with the branch
rule above, is required for the environment); the `ref` input picks the code that is built and deployed.

### Approve

The run stops at "Waiting for review" before any step runs (no checkout, no secret). Open it (Actions → the run,
or the e-mail/notification GitHub sends), click **Review deployments**, tick `production`, optionally add a
comment, then **Approve and deploy** (or **Reject**). From the CLI:
`gh run view <run-id> --web`. An unapproved run times out after 30 days and deploys nothing.

After it finishes, the run's summary shows the git SHA, the bundle sha256, the Worker version id and the
advisory smoke result. Record them with the other deployed versions (ops-checklist §6), then run the
authoritative smoke check from Orca (above).

### Roll back (owner, locally)

The workflow never rolls back. On the owner's machine, logged in as in O-2 (or with the scoped token in the
shell):

```bash
W="npx --yes wrangler@4.177.0"; CFG=apps/cloudflare/wrangler/staging/wrangler.jsonc
$W deployments list --config "$CFG"                          # find the previous good version id
$W rollback <version-id> --config "$CFG" --message "rollback: <reason>"
```

The same limits as §6 apply (a rollback does not undo DO migrations or secrets). To stop deploys from Actions
altogether: delete the two environment secrets or revoke the token (ops-checklist §1); the running Worker is
not affected.

## 6. Rollback, switch-off and delete

- **Roll back code:** `$W deployments list --config "$CFG"`, then
  `$W rollback <version-id> --config "$CFG" --message "rollback: <reason>"`. A rollback does not undo DO
  migrations or secrets. After `v2`, Cloudflare may refuse a rollback to `aee2fba4` (a version from before
  a DO migration). If so, switch the demo off as in §5.1, or switch the hostname off as below.
- **Switch off quickly, keep everything:** Worker `payg-staging` → Settings → Domains & Routes → remove
  `payg.egpivo.dev` (the hostname disappears; the Worker, its DOs and the Access app stay). Re-attach with
  `npm run -s payg:cf-preflight && $W deploy --config "$CFG"`.
- **Delete:** `$W delete --config "$CFG"` (Worker `payg-staging` only). This removes the script, its custom
  domain and that hostname's DNS record, and its Durable Object data (MOCK data only). Then delete the Access
  application for `payg.egpivo.dev`. Check that `dig +short payg.egpivo.dev` is empty and the apex is
  unchanged. Never delete by any other name; nothing else in the account is involved.
- `$W logout` when done, if the machine is shared.

## 7. How far from deploy

First deploy done by the owner (version `aee2fba4`). For the demo renter: review and merge of this PR,
then §5.1 (preflight, dry run, deploy, verify), roughly 10 minutes of owner time. None of the open questions
below blocks it.

## 8. Open questions (owner)

1. **Empty dashboard: answered with a MOCK demo renter (§1.1).** Still open: (a) the campaign stays `ACTIVE`
   only for its 180 s rental period, and the venue and livestream primitives are 300 s, so after a few minutes
   every demo rental shows `ended`. Is a dashboard of finished MOCK rentals enough, or should the plan run
   again on a schedule? That needs a cron trigger, which the preflight refuses today, or a re-run on read after N hours.
   (b) The demo payments are made by the Worker's own MOCK payer, not by the MCP's payment core, so the
   dashboard's "customer" rows are the seeder's records, not a `PaymentJournal`. Acceptable for staging?
2. **Access JWT signature (F-2).** Accept header checks + "Access is the only route" for now, or add
   signature verification (needs either an allow-listed egress to `<team>.cloudflareaccess.com/cdn-cgi/access/certs`
   or a pinned key that rotates)?
3. **One script with self service bindings** instead of one script per role (D-4(b)) — needs a note in the
   Task 015 design doc / an ADR. Self service bindings are proven in Miniflare, not yet against the real API.
4. **Custom domain in the config** (attached by `wrangler deploy`), which is why Access must come first (O-5
   before O-6). Alternative: no route in the config and attach the domain in the dashboard after deploy.
5. The owner's e-mail is committed in the config and code-side allow-list (it already appears in the plan).
6. Workers Logs (`observability.enabled`) on — method/status/duration only. Keep?
