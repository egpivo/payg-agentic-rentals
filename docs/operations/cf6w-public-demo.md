# Public read-only demo of `payg-staging` (`https://payg.egpivo.dev/demo/`): owner runbook

Status: **prepared, not deployed.** Nobody but the owner deploys, and nobody has changed Cloudflare Access,
DNS, the Worker, its secrets or any other account setting for this change. Payments stay **MOCK**. No
change to `apps/rental-mcp/src/payments/` or GuardedSigner, no remote MCP, no OAuth.

Goal: judges open the dashboard **without signing in**, strictly read-only, while everything else on
`payg.egpivo.dev` stays behind Cloudflare Access exactly as today.

Security review of every endpoint: [`docs/security/payg-staging-public-exposure.md`](../security/payg-staging-public-exposure.md).
Base deploy runbook: [`cf6w-workers-deploy.md`](cf6w-workers-deploy.md) (its §5.1 redeploy commands are reused below).

## 1. What changes

| | Before (main `4ed06a9`) | After this PR + the owner steps below |
|---|---|---|
| `https://payg.egpivo.dev/` and every other path | Access (owner only) + Worker checks the Access headers | **unchanged** |
| `https://payg.egpivo.dev/demo/…` | Access (owner only); the Worker answered 404 | Access **Bypass** for this path only; the Worker answers a fixed allow-list (below) from a sanitized MOCK snapshot |

The public view is decided by the **path** in the Worker (`/demo` and `/demo/*`), never by headers: a forged
or a real Access header on a `/demo` request is ignored, so a public request can never become an owner
request. Every path outside `/demo` still answers 403 `ACCESS_REQUIRED` without the Access headers, so even a
too-broad Bypass would not open the owner dashboard, `/healthz`, or anything else (see §5 for the check).

Public allow-list (GET only; everything else under `/demo` is 404, every other method 405):

| Path | Answer |
|---|---|
| `/demo` | 308 → `/demo/` |
| `/demo/`, `/demo/index.html`, `/demo/app.js`, `/demo/present.js`, `/demo/app.css` | the unchanged dashboard files (they now use relative paths, so the same files work under `/` and `/demo/`) |
| `/demo/api/rentals[?category=…&limit=…]` | the MOCK demo renter's rentals, public aliases (`demo-campaign-1`, …), no cursor |
| `/demo/api/rentals/<alias>/composition`, `/demo/api/rentals/<alias>/payments` | the rental tree and MOCK payment rows, ids replaced by aliases |
| `/demo/api/policy` | the fixed read-only MOCK policy summary |

Where the data comes from: the demo renter (`DemoRenterDO`) **publishes a sanitized snapshot** when its seeding
plan finishes and when the owner views the protected dashboard (at most once a minute). A public request
only reads that stored snapshot: it never seeds, never calls a provider, the facilitator or the router,
never arms an alarm and never writes. A test (`apps/cloudflare/test/cf6w-public-demo.test.ts`) dumps every
Durable Object table before and after a burst of public requests (all allowed paths, denied paths, bad
queries, every write method, forged Access headers) and asserts they are identical; the same measurement
does see the write an owner read causes.

Switch in the Worker: var `PAYG_PUBLIC_DEMO` (`"1"` in the reviewed config; needs `PAYG_DEMO_DATA=1`, MOCK
staging; the preflight refuses anything else). With `"0"`, every `/demo` path is 404.

## 2. What stays protected (unchanged)

- The owner dashboard `/`, `/index.html`, `/app.js`, `/present.js`, `/app.css`, its live API `/api/*`
  (real rental ids, live provider reads, lazy seeding), and `/healthz`: Access (owner only) **and** the
  Worker's Access-header check.
- Everything else: `/mcp`, OAuth paths, `/t/…` provider paths, `/internal/…`: Access, then 403/404 in the
  Worker. The role entrypoints (router, providers, composites, devices, mock facilitator) are service
  bindings of the script to itself, with no HTTP route of their own; the Durable Objects have no route.
- No KV/D1/R2, no remote MCP, no OAuth, no payment core, no signer, no outbound network (fetch guard).
- The Access application for `payg.egpivo.dev` itself (path empty, Allow → `egpivo@gmail.com`) is **not
  edited**.

## 3. Owner steps, in this order

### A-1. Review and merge this PR (the owner)

Nothing is public after the merge: `/demo` is still behind the existing Access application.

### A-2. Redeploy the Worker (same commands as `cf6w-workers-deploy.md` §5.1)

From a clean checkout of the merged commit:

```bash
W="npx --yes wrangler@4.177.0"
CFG=apps/cloudflare/wrangler/staging/wrangler.jsonc
export WRANGLER_SEND_METRICS=false
git status --short                                   # must be empty
npm ci --no-audit --no-fund
npm run -s payg:cf-preflight; echo "exit $?"         # must print "ok":true and exit 0
$W whoami                                            # the egpivo@gmail.com account
$W deploy --dry-run --config "$CFG" --outdir /tmp/payg-staging-dry-run   # only adds var PAYG_PUBLIC_DEMO; no binding, DO or migration change
npm run -s payg:cf-preflight && $W deploy --config "$CFG"               # note the new version id
```

No DO migration, no secret, DNS or route change. `/demo` is still behind Access at this point.

### A-3. Publish the first snapshot and check it while still protected

In a browser signed in through Access:

1. Open `https://payg.egpivo.dev/` (the owner dashboard). This is the owner read that publishes the public
   snapshot (and seeds the demo renter if it was empty; then reload after ~30 s).
2. Open `https://payg.egpivo.dev/demo/`. Access still lets the owner in; the Worker answers the public view.
   It must show the same three MOCK rentals with `demo-…` ids. `https://payg.egpivo.dev/demo/api/rentals`
   → `"ok":true,"mode":"MOCK"`, `data.demo.publishedAt` set, three items.

If `data.demo.status` is `not_published`, reload `/` once (the snapshot is published on the owner's
unfiltered list read when the plan is not seeding).

### A-4. Access: add ONE new self-hosted application with a Bypass policy for `/demo` only

Zero Trust → Access → Applications → **Add an application** → **Self-hosted**:

- Application name: `payg-staging public demo (read-only)`.
- Application domain: subdomain `payg`, domain `egpivo.dev`, **path `demo`**. Add a second destination
  with path `demo/*` if the dashboard offers it as a separate entry (Access matches the most specific
  application path; the Worker answers only `/demo` and `/demo/*` publicly in any case).
- Policy: one policy, action **Bypass**, Include → **Everyone**. No other policy in this application.
- Leave identity providers, session settings and "Instant Auth" as they are (Bypass does not use them).

Do **not**: edit or delete the existing application for `payg.egpivo.dev` (path empty), add Everyone /
Bypass / Service Auth to it, add a Bypass for `/`, `/api`, `/healthz` or the whole hostname, or create a
new hostname or DNS record.

Note: Access does not log Bypass requests. The Worker logs every request (`staging.http`: method, status,
duration, no path/IP/header) to Workers Logs.

### A-5. Rate limit at the zone (recommended)

Security → WAF → **Rate limiting rules** → Create rule (zone `egpivo.dev`):

- Name: `payg public demo`.
- If incoming requests match: `(http.host eq "payg.egpivo.dev" and starts_with(http.request.uri.path, "/demo"))`.
- Characteristics: IP. Rate: **60 requests per 10 seconds** (an open dashboard tab polls about 8 per 10 s).
- Action: Block, duration 10 seconds (the Free plan's values are fine).

Also recommended (already in `cf6w-workers-deploy.md` O-8): the custom rule
`(http.host eq "payg.egpivo.dev" and not http.request.method in {"GET"})` → Block. The Worker answers 405 anyway.

Built into the Worker regardless of the zone rules: public API answers carry `Cache-Control: public,
max-age=30` and are served from the Workers Cache API (canonical keys only: the validated route, no header,
no unknown parameter; unknown parameters are 400), static files `max-age=300`; a best-effort per-isolate
budget of 300 requests per minute per client IP (`CF-Connecting-IP`) answers 429 with `Retry-After`. Each
cache miss is one SELECT of one row in one Durable Object.

## 4. Verify (owner, after A-4)

From a machine that is **not** signed in (or a private window):

```bash
H=https://payg.egpivo.dev
curl -s -o /dev/null -w '%{http_code}\n' $H/demo/                        # 200
curl -s $H/demo/api/rentals | head -c 300; echo                         # {"ok":true,"mode":"MOCK","data":{... "rentalId":"demo-...
curl -s -o /dev/null -w '%{http_code}\n' $H/demo/api/policy              # 200
curl -s -o /dev/null -w '%{http_code}\n' -X POST $H/demo/api/rentals     # 405 (or 403 from the WAF rule)
curl -s -o /dev/null -w '%{http_code}\n' $H/demo/mcp                     # 404
curl -s -o /dev/null -w '%{http_code}\n' -H 'Origin: https://evil.example' $H/demo/api/rentals   # 403
curl -sI $H/demo/api/rentals | grep -i -E 'access-control|cache-control|content-security'       # no access-control-*; public, max-age=30; CSP
# Still protected: each must be a 302 to <team>.cloudflareaccess.com (Access), NOT a 403 JSON from the Worker.
for p in / /api/rentals /api/policy /healthz /mcp /app.js; do
  curl -s -o /dev/null -w "$p %{http_code} %{redirect_url}\n" $H$p
done
```

If any of the "still protected" paths answers **403 with a JSON body** (`ACCESS_REQUIRED`) instead of a
302 to Access, Access is no longer in front of it: the Bypass is too broad. Remove the new application (§6)
and re-check. (The Worker's 403 is a second line, not the authentication: it does not verify the Access JWT
signature, F-2.)

In a browser (private window): `https://payg.egpivo.dev/demo/` shows the dashboard with three MOCK rentals
and no sign-in. `https://payg.egpivo.dev/` still asks for the Access login.

## 5. What a judge sees, and how fresh it is

The snapshot shows the demo rentals as they were at `publishedAt` (in `/demo/api/rentals` → `data.demo`).
The campaign rental is `ACTIVE` for 180 s after seeding, then `ENDED`; the public view shows whichever state
the last publish saw. **Before sharing the link, open the owner dashboard once** (A-3 step 1) so the snapshot
is current. Provider DOs forget demo rentals after 7 days without owner reads (idle deletion); the next
owner read re-seeds and the following owner read (after seeding) republishes. Public reads never extend or
refresh anything.

## 6. Turn it off

- **Immediately (no deploy):** Zero Trust → Access → Applications → delete `payg-staging public demo
  (read-only)`. `/demo` is behind the owner-only application again on the next request.
- **In the Worker as well:** a reviewed change that sets `PAYG_PUBLIC_DEMO` to `"0"` in
  `apps/cloudflare/src/staging/staging-layout.ts` (regenerate: `node --import tsx apps/cloudflare/src/generate.ts --write`),
  then the A-2 preflight + deploy. Every `/demo` path is then 404 even for the owner.
- Rolling back the Worker version (`$W rollback <version-id>`) to the pre-PR version also makes `/demo` 404
  (no migration was added, so the rollback is allowed).
- The stored snapshot row (`demo_public` in `DemoRenterDO`) is MOCK data with public aliases only; it is
  removed with the Worker or left in place harmlessly.

## 7. Open questions (owner)

1. **Path vs hostname.** This uses a path (`/demo/`) under the existing hostname, which needs only one new
   Access application and no DNS change. A separate hostname (e.g. `demo.payg.egpivo.dev`) would isolate it
   further but needs a new route/custom domain and a DNS record. Keep the path?
2. **Freshness.** The public view is a snapshot published by owner reads and by the end of each seeding run.
   Is "open the owner dashboard before sharing the link" acceptable, or should the snapshot refresh on its
   own (that needs a periodic alarm, which also keeps the providers from idling out)?
3. **Labeling.** The console shows the snapshot with the same `LIVE` freshness badges it observed at publish
   time and its footer says it refreshes every 5 s (it does re-poll, the data changes only on publish). The
   API carries `data.demo.publishedAt` and a note; the UI does not display them (no UI change in this PR).
   Add a one-line "public snapshot published at …" banner in a follow-up?
4. **Zone rate-limit rule (A-5).** Apply it, and are 60 requests / 10 s / IP the right numbers for the judging
   venue (shared NAT)?
5. **What the public may see.** Resource ids (`campaign-01`, `room-01`, `ad-slot-01`), provider ids, the
   composite manifest hash, MOCK amounts, asset id and network name, and timestamps are shown; rental,
   request, payment and transaction ids, payer/payee addresses, tenants, keys and tokens are not (security
   review §3). Is that the right line?
