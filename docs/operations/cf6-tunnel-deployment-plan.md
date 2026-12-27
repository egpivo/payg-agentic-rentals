# CF-6: Demo/Staging deployment through Cloudflare Tunnel (plan)

> **Superseded for the cloud side (2026-12-27):** the staging deployment now targets Cloudflare Workers, MOCK only, as one Worker `payg-staging` on `payg.egpivo.dev` behind Access. See [`cf6w-workers-deploy.md`](cf6w-workers-deploy.md). The tunnel parts of this plan are not pursued; CF-6a (the host runtime) is unchanged.

Status: **Draft.** The cloud side (tunnel, DNS, Access) is design only and nothing of it has been done. The host-side preparation **CF-6a** is implemented locally (MOCK only) in [`cf6a-local-runtime.md`](cf6a-local-runtime.md); it closes B-1 to B-4 (§11). No deploy, no Cloudflare account or API use, no DNS, Access or tunnel changes, no `cloudflared` installed, no secrets, keys or wallets created or handled. Payments stay **MOCK**. Gate E1 is not authorized and nothing here authorizes it. No change to `apps/rental-mcp/src/payments/`, GuardedSigner, the security tests or any ADR.

Baseline: `main` at `ad44d30` (Task 015 CF-5, PR #52).

Owner decisions on this plan (**2026-12-27**):

| # | Decision |
|---|---|
| A-1 | Use the documented architecture (this plan), **with no remote MCP** at first (§5) |
| A-2 | **Persistent** demo state: SQLite, journals, runtime data and logs survive host and process restarts, plus an explicit, safe demo **reset** procedure (option (a); implemented in CF-6a) |
| A-3 | **Cloudflare Access with individual e-mail identities only**: no shared login, no shared account; **owner only** at first (§4.3, §10) |
| A-4 | Proceed with CF-6a (local only, MOCK only) |

Owner decisions this plan builds on (**D-15, decided by the owner 2026-12-27**):

| Item | Decision |
|---|---|
| Cloudflare account | `egpivo@gmail.com` |
| DNS zone | `egpivo.dev`. Public DNS shows the Cloudflare nameservers `aria.ns.cloudflare.com` and `pedro.ns.cloudflare.com`. The apex hosts the owner's blog and **must not be touched** |
| Hostname | `payg.egpivo.dev`. It does not exist yet (NXDOMAIN at the time of writing) |
| Environment | Demo/Staging |
| Application host | this Orca server |
| Runtime | the existing persistent **Node.js** stack (`payg:up`: primitive providers, composites, mock facilitator, dashboard, `rental-server`, `node:sqlite`), **not** Cloudflare Workers |
| External access | Cloudflare Tunnel (`cloudflared`, outbound connections only) |
| Secrets | owner-managed; never shown to agents, never committed |

This changes the runtime that [Task 015](../product/task-015-cloudflare-design.md) designed (Workers + Durable Objects, CF-1 to CF-5). §1 says what of CF-1 to CF-5 is used, unused or deferred, and which decisions are superseded or need revisiting. The Task 015 design doc is **not** edited here; §1.4 lists the changes it needs.

---

## 0. Summary

```
 Browser (allow-listed owner/reviewers)
     │ HTTPS, TLS terminated at the Cloudflare edge (Universal SSL for egpivo.dev)
     ▼
 Cloudflare edge ── Access application "payg.egpivo.dev" (Allow: listed e-mails only)
     │          ── optional WAF rule: only GET/HEAD to payg.egpivo.dev
     │ tunnel (QUIC/HTTP2, outbound from the Orca server; no inbound port opened)
     ▼
 cloudflared (system service, own user, token in an owner-only file)
     │ ingress: payg.egpivo.dev → http://127.0.0.1:8790 (Host header rewritten to 127.0.0.1:8790)
     │          everything else → http_status:404
     ▼
 Node dashboard (apps/rental-mcp/src/dashboard, 127.0.0.1:8790, GET only)
     │ loopback only
     ▼
 payg:up topology on 127.0.0.1 (never reachable through the tunnel):
   mock facilitator · venue/av/livestream/ads providers + device-sims · event-production · media-campaign
   SQLite files, MCP homes, evidence JSONL: in a private data directory, never served
 Customer MCP: stdio only, started locally by an agent on this host (never exposed)
```

- **Exactly one thing is reachable from the internet: the read-only dashboard**, and only after Cloudflare Access login.
- **MCP is not exposed in this step** (no remote MCP); stdio MCP is never exposed.
- Providers, composites, devices, the mock facilitator and all `POST` routes stay on loopback.
- **MOCK only**, enforced by the existing code refusals plus a preflight refusal check (§9).
- Four blockers had to be closed before start (§11): persistence across restarts (B-1), the dashboard Host/Origin check behind the tunnel (B-2), process supervision on this host (B-3) and the MOCK preflight (B-4). CF-6a closes them locally; B-3 still needs the owner to install the supervision (cf6a-local-runtime.md §4).

---

## 1. Impact on Task 015 (CF-1 to CF-5)

### 1.1 Why the runtime changes

Task 015 designed a self-contained MOCK sandbox on Workers (D-1(a)), with per-principal tenancy (D-11), OAuth for the dashboard and remote MCP (D-6, D-10) and Durable Objects as the source of truth (D-3, ADR-CF1). D-15 now picks the opposite deployment shape: the **existing Node runtime** (D-14 "reference runtime") on one host, reached through a tunnel. Nothing runs on Workers. Cloudflare is used only as the edge: DNS, TLS, Tunnel and Access.

### 1.2 Phases

| Phase | What it built | Status under this plan | Notes |
|---|---|---|---|
| CF-0 Spike | compatibility report (`spikes/cf0/REPORT.md`) | **Unused** (historical) | its findings only matter for the Workers path |
| CF-1 Storage port | `SqlPort` + `_schema` table, Node implementation (`apps/rental-server/src/sql-port.ts`, `sql-port-node.ts`) | **Used** | the deployed providers and composites run on the Node `SqlPort` and `node:sqlite`. It is the only CF phase whose code runs in this deployment |
| CF-2 Primitive on Workers | `ProviderDO`, `DeviceDO`, `MockFacilitatorDO`, `payg-router`, fetch guard (`apps/cloudflare/src/*`) | **Unused, deferred** | stays in the repo; its Miniflare tests keep running in `npm test`; nothing is built or published |
| CF-3 Composites on Workers | `CompositeDO`, multiplexed alarms, bounded discovery | **Unused, deferred** | same as CF-2 |
| CF-4 Remote MCP | `payg-mcp`, `RenterDO`, OAuth (`workers-oauth-provider`), stub IdP, sealed per-renter MOCK key | **Unused, deferred** | no remote MCP is exposed (§5). The persisted, sealed MOCK key (D-2) is not used: the Node MCP keeps its ephemeral per-process MOCK key, on the agent side, as ADR-A1 requires |
| CF-5 Dashboard on Workers | `payg-dashboard` (Static Assets, GET-only API, first-party session cookie) | **Unused, deferred** | the **Node** dashboard (`apps/rental-mcp/src/dashboard/`) is exposed instead. Its GET-only rules are the same ones CF-5 ported; authentication comes from Cloudflare Access instead of the CF-5 session cookie |
| CF-6 "Staging deploy" | defined in Task 015 §5.2 as a Workers deploy gated by D-15 | **Redefined** | CF-6 is now this tunnel deployment of the Node runtime. A Workers deploy would be a later, separate gate (call it CF-7) and needs its own owner authorization |

The Workers code (CF-2 to CF-5) is **not removed**. It remains a tested, local-only target. Choosing the tunnel now does not close the Workers path; it postpones it.

### 1.3 Decisions and ADRs

| Decision | Task 015 answer (2026-12-26) | Under this plan | Action |
|---|---|---|---|
| D-1 Scope of hosting | (a) everything on Cloudflare | **Superseded for CF-6.** Nothing runs on Cloudflare; the edge only fronts a local Node host. This is not D-1(b) either: no provider is exposed, only the dashboard | owner re-decision recorded as part of D-15; note in Task 015 |
| D-2 Server-side signing | persisted, sealed per-renter MOCK key in `RenterDO`, 3 conditions | **Not exercised.** No hosted signing exists. Agent-side stdio MCP with an ephemeral MOCK key, ADR-A1 unchanged | none now; still binding for any future Workers MCP |
| D-3 DO SQLite as source of truth | (a) | **Not applicable.** `node:sqlite` files are the source of truth | none; stays valid for the Workers path |
| D-4 Script layout | (b) one script per role | not applicable | none |
| D-5 Internal protocol | (a) HTTP via bindings, RPC internal | not applicable. The Node runtime already speaks HTTP on loopback | none |
| D-6 OAuth upstream IdP | (a) Auth0 + stub IdP | **Not used.** Access uses its own login method (§4.3) | revisit only when remote MCP is exposed |
| D-7 Profile mapping | (a) scopes on one `/mcp` | not applicable (no remote MCP) | revisit with remote MCP |
| D-8 Payment-core exception | try shims outside `payments/` | not applicable. The Node payment core runs unchanged | none |
| D-9 Workers test runner | Miniflare from `node:test` | unchanged (tests still run) | none |
| D-10 Dashboard authentication | (a) same OAuth as MCP, session cookie | **Superseded for CF-6 by option (b), Cloudflare Access in front** | **approved by the owner 2026-12-27 (A-3)** |
| D-11 Tenancy | (a) per-principal sandbox | **Revisited for CF-6 (A-3).** Access admits **individual e-mail identities only** (no shared login), and only the owner at first. Behind Access the dashboard still shows one MOCK renter dataset (the `demo` profile home of the host); per-viewer tenancy is not built | decided 2026-12-27 (A-3). Adding a second person to the Access list is a new owner decision, because they would see the same MOCK rentals |
| D-12 Dependencies | dev now, runtime at CF-4 | no new npm dependency. `cloudflared` is a host package, not an npm dependency | owner installs it (§12 O-1) |
| D-13 Data lifecycle | disposable, 7-day idle deletion, `reset` | **Decided for CF-6 (A-2):** persistent state kept across restarts; explicit, safe reset (`npm run payg:reset`); no automatic deletion | implemented in CF-6a (B-1) |
| D-14 Keep the local runtime | (a) Node is the reference | **Reinforced.** Node is now also the deployed runtime | none |
| D-15 Deploy authorization | deferred | **Decided 2026-12-27** (table above) | record in Task 015 §6 |

| ADR draft | Under this plan |
|---|---|
| ADR-CF1 DOs are the source of truth on Cloudflare | not applicable; stays Proposed for the Workers path |
| ADR-CF2 hosted MCP is MOCK-only | not exercised (no hosted MCP); stays Proposed |
| ADR-CF3 no public route to providers | **its principle carries over**: providers have no public route because they bind loopback and the tunnel ingress names only the dashboard. Bindings are replaced by loopback + ingress |
| ADR-CF4 remote MCP authorization | deferred |
| **ADR-CF5 (new, Proposed)** | see §13 |

### 1.4 Changes the Task 015 design doc needs (not made here)

1. Status line: add "D-15 decided 2026-12-27: CF-6 is a Cloudflare Tunnel deployment of the Node runtime; see `docs/operations/cf6-tunnel-deployment-plan.md`".
2. §5.2 phase table: CF-6 row → "Tunnel deployment of the Node runtime (this plan)"; add a CF-7 row "Workers staging deploy, needs a separate gate".
3. §6 D-15: record the decision (account, zone, hostname, environment, host, runtime, access, secrets).
4. §6 D-1, D-10, D-11, D-13: add "superseded/revisited for CF-6" notes as in §1.3, without changing the 2026-12-26 records.
5. §2.2 table, dashboard row: note that in CF-6 the Node dashboard's Host check is satisfied by the tunnel's Host rewrite (§4.2).
6. §9: add ADR-CF5 (Proposed).
7. Header "Non-goals: … deployment": point to this plan for the tunnel deployment.

---

## 2. Services and ports on this host

`payg:up` (`apps/e2e/src/payg-up.ts` → `payg.ts` → `topology.ts`) starts every process below as a child, each with an environment built from scratch (`PATH` plus explicit MOCK values; `topology.ts:93-96`, `payg.ts:159-169`), so ambient shell variables are not inherited.

| Service | Entry | Listens on | Port | Exposed through tunnel? |
|---|---|---|---|---|---|
| Dashboard (demo profile) | `apps/rental-mcp/src/dashboard/main.ts` | `127.0.0.1` only (`main.ts:40` refuses anything else) | **8790** (fixed, `PAYG_DASHBOARD_PORT`) | **Yes, the only one**, behind Access |
| Mock facilitator + mock algod/indexer | `apps/rental-mcp/src/runtime/mock-facilitator-main.ts` | `127.0.0.1` | ephemeral under `payg:up`; **8800** under `payg:serve` (CF-6a) | **Never.** It accepts `POST /verify` and `/settle` |
| Primitive providers ×4 (`venue`, `av`, `livestream`, `ads`) | `apps/rental-server/src/main.ts` via `launch-providers.ts` | `127.0.0.1` (`bindHost`, `BIND_HOST_NOT_LOOPBACK`) | ephemeral under `payg:up` (the 84x2 ports in `config/providers/*.example.json` are rewritten per run); **8801/8803/8805/8807** under `payg:serve` | **Never.** `POST /rentals`, `/activate`, `/release`, `/cancel`, `/renewals`, `/access-token/rotate`, `/internal/introspect` |
| Device simulators ×4 | `apps/device-sim/src/main.ts` | `127.0.0.1` | ephemeral; **8802/8804/8806/8808** under `payg:serve` | **Never.** `POST /device/:id/operations` |
| Composite B `event-production` | `apps/composite-provider/src/main.ts` | `127.0.0.1` | ephemeral; **8811** under `payg:serve` | **Never** |
| Composite A `media-campaign` | same | `127.0.0.1` | ephemeral; **8812** under `payg:serve` | **Never** (this is the customer target the agents rent from) |
| Customer MCP (`demo`, `readonly`) | `apps/rental-mcp/src/main.ts` | **stdio**, no socket | n/a | **Never** |
| Admin / owner tools (`mcp:journal`, keystore and unlock CLIs, `check:providers`) | `apps/rental-mcp/src/cli/*`, `apps/rental-server/src/check-instances.ts` | local CLI, no socket | n/a | **Never** |
| `cloudflared` metrics | `cloudflared --metrics` | must be `127.0.0.1` | e.g. 20241 (pick at install) | **Never** |

Rules:
- Ingress names **one** origin: `http://127.0.0.1:8790`. No wildcard, no port range, no second hostname.
- No process binds `0.0.0.0`, `::` or a LAN address. Verification: `ss -ltnp` shows only `127.0.0.1`/`::1` listeners for `node` and `cloudflared` (step V-6).
- No inbound firewall or router port is opened. The tunnel is outbound only.

Observation from the agent sandbox (2026-12-27): `cloudflared`, `systemctl` and `ss` are not available there and PID 1 is not systemd; the kernel string reports WSL2. The owner must confirm what the real host provides (B-3).

---

## 3. Tunnel architecture

### 3.1 Named tunnel, remotely managed, token-run

- One **named** tunnel, proposed name `payg-demo`, in the `egpivo@gmail.com` account. No quick tunnels (`trycloudflare.com`), no legacy certificate-based origin.
- **Remotely managed** (created in Zero Trust → Networks → Tunnels): the connector runs with a tunnel token only. The token is the only secret on the host (§10).
- Ingress (public hostname) is configured by the owner in the dashboard. Its exact content is below and is the reviewable reference; any difference is a deployment defect.

### 3.2 Ingress rules (reference, equivalent YAML)

```yaml
# Reference only. Entered by the owner in the tunnel's "Public Hostname" settings.
# No secret here. Not deployed from the repo.
tunnel: payg-demo
ingress:
  - hostname: payg.egpivo.dev
    # Optional tightening: only the dashboard's own paths reach the origin.
    path: ^/(|index\.html|app\.js|present\.js|app\.css|api/.*)$
    service: http://127.0.0.1:8790
    originRequest:
      httpHostHeader: 127.0.0.1:8790   # B-2: the dashboard accepts only its own loopback Host
      connectTimeout: 10s
      noTLSVerify: false               # origin is plain HTTP on loopback; no TLS settings needed
      disableChunkedEncoding: false
  - service: http_status:404           # catch-all: every other hostname and path
```

- Exactly one hostname, `payg.egpivo.dev`. No `*.egpivo.dev`, no apex, no `www`.
- Catch-all `http_status:404` so a request that reaches the connector with any other Host gets nothing.
- The `path` rule is defence in depth: the dashboard already returns 404 for every other path (`server.ts:126`).
- Private network routing (WARP-to-tunnel, CIDR routes) stays **off**. No SSH, RDP or TCP services on this tunnel.

### 3.3 DNS

- Exactly one new record: `payg` `CNAME` `<tunnel-id>.cfargotunnel.com`, **proxied** (orange cloud). The dashboard creates it when the public hostname is added.
- No other record in `egpivo.dev` is created, edited or deleted. The apex and the blog records stay as they are. The owner exports the zone (DNS → Export) before and after and compares the two files (V-1).

---

## 4. TLS and dashboard access

### 4.1 TLS

- The browser connects to the Cloudflare edge over HTTPS. The certificate is Cloudflare's Universal SSL for `egpivo.dev` (covers `payg.egpivo.dev`, one level deep). No certificate is issued or stored on the host.
- Edge → connector: the tunnel's own encrypted transport (QUIC or HTTP/2 over TLS), initiated outbound by `cloudflared`.
- Connector → origin: plain HTTP on `127.0.0.1`, never leaves the host.
- Zone settings the owner checks (not changes, unless they differ): "Always Use HTTPS" on; minimum TLS 1.2. HSTS is **not** turned on for the zone as part of this task, because it would also affect the apex blog.

### 4.2 The dashboard is GET-only (verified from source)

Routes of the Node dashboard (`apps/rental-mcp/src/dashboard/server.ts`), all at `ad44d30`:

| Path | Method | What it returns |
|---|---|---|
| `/`, `/index.html` | GET | static page (allow-list, `server.ts:23-29`) |
| `/app.js`, `/present.js`, `/app.css` | GET | static assets (same allow-list) |
| `/api/rentals?category&cursor&limit` | GET | own rentals list (`server.ts:97`), inputs validated |
| `/api/policy` | GET | the MOCK spending policy summary (`server.ts:109`) |
| `/api/rentals/:id/composition` | GET | composition tree (`server.ts:112`) |
| `/api/rentals/:id/payments` | GET | MOCK payment evidence (same) |
| anything else | GET | 404 `NOT_FOUND` (`server.ts:126`) |
| any path | **any other method, HEAD included** | **405** `METHOD_NOT_ALLOWED` (`server.ts:74`) |

- There is **no** payment, reservation, activation, release, policy-write or admin route on the dashboard. Every state change lives on the providers and the MCP, which are never exposed.
- Every API body passes the redactor (renterKeys, access tokens, signed bytes). Static files come from a fixed list; no filesystem path is derived from the URL, so `..`, `.sqlite`, `.jsonl` or any other file cannot be requested.
- Security headers on every response: strict CSP (`default-src 'none'`, `frame-ancestors 'none'`), `nosniff`, `no-referrer`, `DENY` framing, `no-store`.
- **Host check (B-2).** The dashboard accepts only `Host: 127.0.0.1:8790` or `localhost:8790` (`server.ts:78`) and answers 403 `FORBIDDEN_HOST` otherwise. Behind the tunnel the browser sends `Host: payg.egpivo.dev`, so the ingress rewrites it (`httpHostHeader: 127.0.0.1:8790`). This needs no code change. **Verified locally in CF-6a** with an ingress emulator (Host rewritten, Cloudflare headers added): pages and `/api/*` 200, other methods 405, files 404, and 403 without the rewrite (cf6a-local-runtime.md §6). The real tunnel is still checked in V-4.
- **Origin check (B-2).** A request carrying `Origin` other than the loopback authority is refused 403 (`server.ts:84`). Browsers normally send no `Origin` on same-origin `GET` fetches, so the page should work. If a browser does send `Origin: https://payg.egpivo.dev`, the dashboard fails closed (403), which is safe but breaks the page; the fix would be a small code change (an allow-listed public origin from configuration). CF-6a confirmed locally that an explicit `Origin: https://payg.egpivo.dev` is refused (fail closed) and that the page's own requests are same-origin GETs without custom headers; no change was made. A real browser through the real tunnel is checked in V-4.

### 4.3 Cloudflare Access

- One **self-hosted** Access application covering `payg.egpivo.dev` (all paths).
- Policy: **Allow**, include = an explicit list of **individual** e-mail addresses (A-3). At first the list holds **only the owner's address**. No shared login or shared mailbox, no group or distribution-list address, no "everyone", no e-mail domain rules, no "bypass" and no "service auth" policies. Each person logs in as themselves, so Access logs name a person. Adding anyone later is a separate owner decision (D-11).
- Login method: one-time PIN to the person's own e-mail, or that person's own Google login if the owner prefers. Auth0 (D-6) is not needed for this step.
- Session duration: 24 h (owner may shorten). "Enable automatic cloudflared authentication" is not needed.
- **Order matters:** the Access application is created **before** the public hostname is added, so `payg.egpivo.dev` is never reachable without Access, not even for a minute (§12 O-3 before O-4).
- Access cannot restrict HTTP methods. Method restriction comes from the dashboard (405) and, optionally, a zone WAF custom rule: `(http.host eq "payg.egpivo.dev" and not http.request.method in {"GET"})` → Block (O-5).
- **Honest limit:** the dashboard does not validate the `Cf-Access-Jwt-Assertion` header. Requests through the tunnel are always behind Access; a local OS user on this host can still reach `127.0.0.1:8790` directly, which matches today's model (the OS user is the principal, ADR-A3). Validating the Access JWT at the origin is an optional follow-up (F-2).

---

## 5. MCP access

- **First step: no remote MCP.** The Node MCP (`apps/rental-mcp/src/main.ts`) only speaks stdio and has no HTTP transport. Adding one would be new code with authentication, scopes and the custody questions of D-2 and ADR-A1. It is not part of this plan.
- **stdio MCP is never exposed**: not through the tunnel, not through `socat`, `ttyd`, a web terminal or any MCP-over-HTTP proxy (`mcp-proxy`, `supergateway` and similar). The plan's verification includes a check that no such process listens (V-6).
- Agents on this host keep using the plugin launcher (`integrations/payg-rentals/bin/payg.mjs`) with the `demo` and `readonly` profiles that `payg:up` (development) or `payg:serve` (this deployment, CF-6a) writes to `~/.payg/profiles/`. The MCP key stays agent-side and ephemeral (ADR-A1).
- Later options, each needing its own owner gate: (a) the CF-4 Workers remote MCP (OAuth, `RenterDO`, sealed MOCK key, D-2 conditions), or (b) a Streamable HTTP transport for the Node MCP behind Access with service tokens. Neither is recommended for this step.

---

## 6. Health checks

There is no dedicated `/healthz` route today. Adding one is a code change (follow-up F-1). Until then:

| Check | How | Expected |
|---|---|---|
| Dashboard up and MOCK | local: `curl -s -H 'Host: 127.0.0.1:8790' http://127.0.0.1:8790/api/policy` | `200`, `"ok":true`, `"mode":"MOCK"` |
| Dashboard can read the provider | same, `/api/rentals?limit=1` | `200`, `"ok":true` (a provider outage shows as `ok:false`, `retryable:true`) |
| Topology alive | the `payg:up` parent process is running; its JSON line `{"event":"payg.ready","mode":"MOCK",…}` was printed | present |
| Tunnel connected | `cloudflared tunnel info payg-demo` (owner) or Zero Trust → Tunnels status "Healthy"; local metrics `http://127.0.0.1:<metrics>/ready` | `200` with at least 1 connection |
| Public path protected | from outside, without login: `curl -sI https://payg.egpivo.dev/` | `302` to `*.cloudflareaccess.com` (never `200`) |
| Edge to origin | after Access login, open `https://payg.egpivo.dev/` | dashboard page, mode badge MOCK |

CF-6a: `payg:serve` runs the first check itself every 20 s and exits (exit 1, so systemd or the supervisor restarts it) after 3 consecutive failures; `npm run payg:health` runs it by hand. No separate timer is needed. Cloudflare Health Checks/Notifications are optional and owner-only.

---

## 7. SQLite persistence, backups and files that are never served

### 7.1 Where state lives today

`payg:up` keeps everything in temporary directories and deletes them on stop:
- topology run directory `mkdtempSync(<tmpdir>/payg-d2-*)` (`topology.ts:191`), removed on teardown (`topology.ts:413`, `:418`): provider `provider.sqlite` files, composite `composite.sqlite` and `*.orchestration` files, the customer MCP homes (`customers/demo`, `customers/readonly`: `secrets.json`, `payments.json`, `policy.json`), `facilitator-evidence.jsonl`, `network-guard.jsonl`, `logs/`;
- agent topology copies `mkdtempSync(<tmpdir>/payg-agent-config-*)` (`payg.ts:113`), removed on stop (`payg.ts:138`);
- every port except the dashboard's is ephemeral, and the MCP homes bind their secrets and journal to the provider URL (with that port).

So a restart today is a **fresh, empty demo**: all MOCK rentals are gone, and an old MCP home could not be reused anyway because its provider URL would change. This is fine for a demo that resets on restart; it is not "persistent".

### 7.2 Target layout (implemented in CF-6a, B-1)

Implemented as `npm run payg:serve` with `PAYG_RUNTIME_DIR` (layout, fixed ports and reset in cf6a-local-runtime.md §2 and §5). The proposal below is kept for reference; under systemd the directory is `/var/lib/payg-demo` (`StateDirectory=`), with `state/`, `logs/`, `run/` and `archive/` inside.


| Path (proposal) | Content | Mode |
|---|---|---|
| `/var/lib/payg-demo/` (owner: the service user) | root of all runtime state | `0700` |
| `…/providers/<id>/provider.sqlite` (+ `-wal`, `-shm`) | primitive provider state | `0600` |
| `…/composites/<id>/composite.sqlite`, `.orchestration` | composite state | `0600` |
| `…/customers/{demo,readonly}/` | MCP homes (`secrets.json`, `payments.json`, `policy.json`, `DEMO_POLICY.txt`) | dir `0700`, files `0600` |
| `…/evidence/facilitator-evidence.jsonl`, `network-guard.jsonl` | MOCK evidence and guard log | `0600` |
| `/var/backups/payg-demo/` | backups | `0700` |

Requirements for CF-6a: a persistent mode for `payg:up` (fixed base directory instead of `mkdtemp`, fixed loopback ports for every service so provider URLs are stable, no deletion on stop, an explicit `reset` command that deletes the directory). Outside the repository: `*.sqlite`, `*.sqlite-*`, `data/` and `.env*` are already in `.gitignore`, but the data directory must not sit inside the checkout at all.

### 7.3 Backups

- Nightly (owner-enabled timer): a consistent copy of each SQLite file with `VACUUM INTO '/var/backups/payg-demo/<date>/<name>.sqlite'` (or the SQLite online backup API), plus a copy of the MCP homes preserving `0600`. Retention 7 days, matching D-13's 7-day window.
- Backups contain only MOCK data, but the MCP homes hold renterKeys and access tokens, so the backup directory is treated like the data directory: `0700`, never in git, never synced to a shared or cloud location without a separate owner decision.
- Restore: stop the PAYG unit, replace the directory from a backup, start. A restore across a port change is not possible (bound provider URLs), another reason for fixed ports.
- The owner chose persistent state (A-2(a)). Automated backups are not part of CF-6a; a manual stop-copy-start backup is in cf6a-local-runtime.md §5.

### 7.4 Never served

- The tunnel's only origin is the dashboard on `127.0.0.1:8790`. Nothing else is routable.
- The dashboard serves exactly five static files from `apps/rental-mcp/src/dashboard/public/` and five `GET` API paths. It never maps a URL to a filesystem path (`server.ts:23-29`, `:90-95`). SQLite, WAL/SHM, journal (`payments.json`), secrets, policy, evidence JSONL, logs and backups are unreachable by construction.
- No static file server, directory listing, `python -m http.server` or similar runs on this host for PAYG. V-5 requests `/provider.sqlite`, `/../`, `/payments.json`, `/facilitator-evidence.jsonl` through the public hostname and expects 404.
- The repository's TestNet evidence under `docs/operations/evidence/` is not served either (it is just files in the checkout).

---

## 8. Logging, supervision and recovery

### 8.1 Process supervision

Two units, both owner-installed and owner-enabled (sudo), proposed as systemd system units:

- `payg-demo.service`: runs `npm run payg:up` (or the CF-6a persistent variant) as a dedicated, unprivileged user (`payg`), working directory = a read-only checkout at a reviewed commit, `Restart=on-failure`, `RestartSec=5`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ReadWritePaths=/var/lib/payg-demo /home/payg/.payg`, `PrivateTmp=yes`. Environment: **only** `PAYG_DASHBOARD_PORT=8790` and `PATH`; no `PAYG_*` live variables (§9). `ExecStartPre` = the MOCK preflight refusal (§9.2).
- `cloudflared.service`: runs `cloudflared tunnel run` as its own system user (`cloudflared`), `Restart=always`, token from an owner-only file (§10), `--metrics 127.0.0.1:<port>`, `--no-autoupdate` (updates are done by the owner through the package manager). `After=payg-demo.service` is not required: the tunnel returning 502 while PAYG restarts is acceptable and visible.

`payg:up` already stops all children when it receives `SIGTERM` (`payg-up.ts:25`, `payg.ts` `stop()`), so `systemctl stop` is clean. If one child dies, the topology does not restart that child by itself; the watchdog (§6) restarts the whole unit.

**B-3 (CF-6a):** unit template `deploy/cf6/payg-demo.service`, supervisor `deploy/cf6/payg-supervise.sh` (no systemd), and the exact owner commands (systemd in WSL, keepalive / boot task) are in cf6a-local-runtime.md §4. Background: this host reports WSL2. systemd in WSL needs `[boot] systemd=true` in `/etc/wsl.conf`, and WSL must be kept running by Windows (it stops when idle unless configured). If the owner does not want systemd in WSL, the alternative is a supervisor started by the owner's login (e.g. a `tmux`/`screen` session or a user-level process manager), which is weaker: no restart after reboot. Running `cloudflared` as a Windows service that points to the WSL loopback is possible but adds a cross-OS hop and is not recommended.

### 8.2 Logging

- PAYG: each child writes JSON lines; the topology also copies them to `<run dir>/logs/*.log` (`0600`). Under systemd, stdout/stderr go to journald (`journalctl -u payg-demo`). Logs already pass the redactor; no renterKey, access token, signed bytes or secret is logged (existing tests).
- Dashboard: one `dashboard.http` line per request (method, status, ms), no query strings or bodies.
- `cloudflared`: `--loglevel info`, journald. No request bodies or headers.
- Access: login events in Zero Trust → Logs → Access (owner only).
- Retention: journald default size limit; no export to external log services without a separate owner decision.
- Agents may read journald output on the host only if the owner grants it; logs contain no secrets, but the tunnel token must never appear in them (it is passed by file, not on the command line).

### 8.3 Recovery runbook (summary)

| Situation | Action |
|---|---|
| Dashboard returns 5xx or `ok:false` persistently | `systemctl restart payg-demo`; check `journalctl -u payg-demo` |
| Tunnel down (Zero Trust shows "Down") | `systemctl restart cloudflared`; if the token was rotated, owner re-installs the token file |
| `SECRETS_LOCK_STALE` from an MCP | make sure no MCP for that home is running, delete `<home>/secrets.lock` (existing procedure, `docs/development/local-runtime.md`) |
| Suspected exposure or misconfiguration | **kill switch**: owner disables the public hostname (or `systemctl stop cloudflared`). The DNS record then points to an unconnected tunnel and serves an error; nothing local is reachable |
| Corrupted state | stop, restore from backup (§7.3) or `reset` (fresh demo) |
| Full rollback | owner deletes the public hostname (removes the `payg` CNAME), deletes the tunnel and the Access application, uninstalls `cloudflared`. The apex is untouched throughout |

---

## 9. MOCK-only enforcement

### 9.1 What the code already refuses

| Component | Live setting | Behaviour at `ad44d30` |
|---|---|---|
| Customer MCP and dashboard (`apps/rental-mcp/src/config.ts`) | `PAYG_PAYMENT_MODE=live` without `PAYG_LIVE_ACK` = Gate E1 ack | refused, `LIVE_MODE_NOT_AUTHORIZED` (exit 4) |
| | `PAYG_PAYER_ADDRESS` in mock mode | refused |
| | non-loopback `PAYG_PROVIDER_URL` in mock mode | refused, `PROVIDER_NOT_LOOPBACK` |
| Providers (`apps/rental-server/src/settlement-endpoints.ts`) | `PROVIDER_LIVE_SETTLEMENT` other than `testnet`, or `testnet` without `PROVIDER_LIVE_ACK` | refused, `LIVE_MODE_NOT_AUTHORIZED`; MainNet is refused outright |
| | non-loopback facilitator/algod/indexer URL in mock mode | refused, `*_NOT_LOOPBACK` |
| | non-loopback `BIND_HOST` | refused, `BIND_HOST_NOT_LOOPBACK` |
| Dashboard | `PAYG_DASHBOARD_HOST` other than `127.0.0.1` | refused, `DASHBOARD_HOST_NOT_LOOPBACK` |
| Every `payg:up` child | | environment built from scratch with explicit `mock` values (`topology.ts:93-96`, `payg.ts:159-169`); a live variable in the parent shell is not passed on; every child runs the loopback network guard (`loopback-guard.mjs`) |

Note: the Gate E1 TestNet path exists in the code (Task 014A) and is unlocked only by the ack constant. The deployment must make sure that path can never be reached, which is what §9.2 adds.

### 9.2 Preflight refusal check (implemented in CF-6a)

Implemented as `npm run payg:preflight` / the first step of `payg:serve` (`apps/e2e/src/cf6/preflight.ts`), with more checks than listed below (signer and settlement resolved through the services' own config functions, provider configs, profiles, port conflicts); the codes and tests are in cf6a-local-runtime.md §3. The original design:

A script run as `ExecStartPre` of `payg-demo.service` and by hand before any start. It **refuses to start** (non-zero exit, typed code, nothing launched) if:

1. any of these variables is set and non-empty in the unit's environment: `PAYG_LIVE_ACK`, `PROVIDER_LIVE_SETTLEMENT`, `PROVIDER_LIVE_ACK`, `PAYG_KEYSTORE`, `PAYG_UNLOCK_FD`, `PAYG_UNLOCK_FIFO`, `PAYG_PAYER_ADDRESS`, `PAYG_ALGOD_URL`, `PAYG_INDEXER_URL`, `FACILITATOR_URL`, `ALGOD_URL`, `INDEXER_URL`, or `PAYG_PAYMENT_MODE` with any value other than `mock` → `CF6_LIVE_SETTING_PRESENT`;
2. the unit environment contains anything matching `algonode`, `testnet`, `mainnet`, `nodely` or an `https://` facilitator URL → `CF6_LIVE_ENDPOINT_PRESENT`;
3. a keystore file exists in the service user's PAYG directories (`*.keystore`, `keystore.json`) → `CF6_KEYSTORE_PRESENT`;
4. the data directory is not `0700` or is inside the repository checkout → `CF6_DATA_DIR_UNSAFE`;
5. the dashboard port is not 8790 or the dashboard host is not `127.0.0.1` → `CF6_DASHBOARD_BINDING`.

After start, a post-check (`ExecStartPost`) requires `/api/policy` to answer `"mode":"MOCK"`; any other mode (`TESTNET`) stops the unit (`CF6_MODE_NOT_MOCK`).

Tests for CF-6a (local, no network): each refusal case above fails the preflight with its code and starts no process; a clean environment passes; the post-check rejects a fake `TESTNET` response.

---

## 10. Security list

- **No secrets in git.** The only deployment secret is the tunnel token. It lives in an owner-created, root-owned file (proposal `/etc/cloudflared/payg-demo.token`, `0600`, owner `cloudflared`), read through `cloudflared tunnel run --token-file` (or `TUNNEL_TOKEN` from a root-only systemd `EnvironmentFile` if the installed version lacks `--token-file`). Never `cloudflared service install <token>` (that writes the token into the unit's command line, visible in `ps`). The repo's secret scanner (`apps/e2e/src/secret-scan.ts`) continues to run in CI.
- **No secrets in agent-readable config.** Agents (the Orca worker user) cannot read the token file, the systemd drop-ins with secrets, or the Cloudflare account. The units in the repo, if any, are templates without values. Agents never run `cloudflared tunnel login` and never hold `cert.pem` or an API token.
- **No Cloudflare API tokens** are created for this deployment. All Cloudflare changes are made by the owner in the dashboard.
- **No MainNet, no TestNet, no real payments.** MOCK only (§9). Gate E1 stays unauthorized.
- **No keys, wallets or keystore migration.** The MCP uses its ephemeral per-process MOCK key; composites use their never-funded sealed `mock_payer`. No keystore is copied to, created on or referenced by this deployment. The TestNet keystore from the Gate E1 procedure, if it exists anywhere, is never moved to this host or the service user.
- **No payment-core change.** `apps/rental-mcp/src/payments/` and GuardedSigner rules are untouched (`git diff main -- apps/rental-mcp/src/payments | wc -l` = 0).
- **Minimal exposure.** One hostname, one origin, GET only, Access in front, catch-all 404, no private-network routes, no remote MCP.
- **Zone safety.** No change to the apex, other records, zone-wide HSTS or zone-wide settings beyond an optional WAF rule scoped to `payg.egpivo.dev`.
- **Least privilege on the host.** Separate `payg` and `cloudflared` users; neither can read the other's files; neither has sudo.
- **Individual identities only (A-3).** Access admits listed individual e-mail addresses only, no shared login; at first only the owner. The dashboard behind it shows one MOCK renter dataset, so anyone added later would see the same demo rentals: adding a person is a separate owner decision.

---

## 11. Deployment blockers

| # | Blocker | Why it blocks | Resolution | Who | Status (2026-12-27) |
|---|---|---|---|---|
| B-1 | `payg:up` state is temporary and its ports are ephemeral (§7.1) | "persistent" deployment and backups are impossible; every restart is a fresh demo | either (a) CF-6a persistent mode (fixed dir, fixed ports, no delete on stop, `reset`), or (b) owner accepts "demo resets on restart" for the first step | owner decides (A-2); agent implements (a) locally, MOCK | **closed locally (CF-6a)**: `payg:serve` persistent mode, fixed ports, `payg:reset`; restart/kill -9 drills pass |
| B-2 | dashboard Host and Origin checks (`server.ts:78`, `:84`) | without the Host rewrite every tunnel request is 403 | `httpHostHeader: 127.0.0.1:8790` in ingress (config); verify locally with a `Host`/`Origin` test; code change only if a browser sends `Origin` | agent verifies locally; owner sets the ingress option | **verified locally (CF-6a)** with an ingress emulator; owner still sets `httpHostHeader` and checks V-4 |
| B-3 | process supervision on a WSL2 host | `cloudflared` and PAYG must survive logout and restart | owner confirms systemd in WSL (`/etc/wsl.conf`) and that WSL stays running; else accept a weaker supervisor | owner only | **prepared (CF-6a)**: unit template, WSL supervisor, owner commands; **owner must install** (cf6a-local-runtime.md §4) |
| B-4 | MOCK preflight refusal does not exist yet (§9.2) | the plan requires a refusal check before start | CF-6a implements it with tests | agent (local), owner approves | **closed (CF-6a)**: preflight + post-check with a test per refusal |
| B-5 | no `/healthz` route | health checks use `/api/policy` instead | acceptable for the first step; F-1 optional | none required | open, not required (F-1) |
| B-6 | `cloudflared` not installed; no tunnel, Access app or DNS record | cannot start | owner steps O-1 to O-6 | owner only | open, owner only (CF-6b) |

Follow-ups (not blockers): F-1 `/healthz` on the dashboard; F-2 validate `Cf-Access-Jwt-Assertion` (Access team domain + AUD) at the origin; F-3 decide whether and how to expose MCP remotely (new gate).

---

## 12. Owner approvals and steps, in order

Legend: **OWNER ONLY** = needs the Cloudflare account, sudo on the host, or a secret; agents cannot and must not do it. **AGENT (local)** = can be done by an agent on a feature branch, local and MOCK only, after the named approval.

### Approvals (decisions, before any step)

| # | Approval | Who |
|---|---|---|
| A-1 | Approve this plan (review of this Draft PR) | **OWNER ONLY** — **decided 2026-12-27**: documented architecture, no remote MCP at first |
| A-2 | B-1 choice: (a) persistent demo state or (b) demo resets on restart | **OWNER ONLY** — **decided 2026-12-27: (a)** persistent, with an explicit safe reset |
| A-3 | Accept for CF-6: D-10 → Cloudflare Access (instead of the OAuth session cookie); D-11 → Access with individual e-mail identities only, no shared login, owner only at first; D-1 superseded for CF-6 (Node runtime behind a tunnel) | **OWNER ONLY** — **decided 2026-12-27** |
| A-4 | Authorize task **CF-6a** (code, local only, MOCK only, Draft PR): preflight refusal + post-check with tests (§9.2), persistent mode if A-2(a), local verification of the Host rewrite and Origin behaviour (B-2), systemd unit **templates without secrets**, optional F-1 | **OWNER ONLY** — **authorized 2026-12-27**; implemented (Draft PR) |
| A-5 | The Access allow-list: exact e-mail addresses and login method | **OWNER ONLY** — owner only at first (A-3); the owner enters the address in Access |

### Steps (after CF-6a is merged)

| # | Step | Who |
|---|---|---|
| O-0 | Host prerequisites (B-3): systemd in WSL enabled and WSL kept running; create users `payg` and `cloudflared`; create `/var/lib/payg-demo` (`0700`, `payg`) and `/var/backups/payg-demo` | **OWNER ONLY** (sudo) |
| O-1 | Install `cloudflared` from Cloudflare's package repository, pinned version, auto-update off | **OWNER ONLY** (sudo) |
| O-2 | Export the `egpivo.dev` zone file (baseline for V-1) | **OWNER ONLY** |
| O-3 | Create the Access application for `payg.egpivo.dev` with the Allow policy from A-5 (**before** O-4) | **OWNER ONLY** |
| O-4 | Create the named tunnel `payg-demo` (remotely managed). Add exactly one public hostname: `payg.egpivo.dev` → `http://127.0.0.1:8790`, HTTP Host Header `127.0.0.1:8790`, optional path rule (§3.2). Catch-all stays 404. This adds the single `payg` CNAME | **OWNER ONLY** |
| O-5 | Optional: WAF custom rule blocking non-GET methods for `payg.egpivo.dev` | **OWNER ONLY** |
| O-6 | Install the tunnel token as an owner-managed secret: `/etc/cloudflared/payg-demo.token`, `0600`, owner `cloudflared`; never pasted into a chat, an agent session, a repo file or a command line | **OWNER ONLY** |
| O-7 | Check out the reviewed commit for the service user; install the unit files from the CF-6a templates; no secret values in them except the token file path | **OWNER ONLY** (sudo); an agent may prepare the templates in CF-6a |
| O-8 | Run the preflight by hand as the `payg` user: must pass with the clean environment and must fail with a planted `PAYG_PAYMENT_MODE=live` (then remove it) | **OWNER ONLY** on the host (an agent may run the same tests locally in CF-6a) |
| O-9 | `systemctl enable --now payg-demo`; check §6 local health (`"mode":"MOCK"`) | **OWNER ONLY** |
| O-10 | `systemctl enable --now cloudflared`; tunnel shows Healthy | **OWNER ONLY** |

### Verification (after O-10)

| # | Check | Expected | Who |
|---|---|---|---|
| V-1 | export the zone again and diff with O-2 | only the new `payg` CNAME (proxied); apex and blog unchanged | **OWNER ONLY** |
| V-2 | `curl -sI https://payg.egpivo.dev/` without login | `302` to Cloudflare Access | anyone (no credentials) |
| V-3 | `curl -sI https://egpivo.dev/` | blog unchanged | anyone |
| V-4 | log in through Access, open the dashboard | page loads, mode badge MOCK, `/api/*` 200 (proves B-2 Host rewrite and Origin behaviour) | **OWNER ONLY** (needs an allowed login) |
| V-5 | with an Access session: `POST /api/rentals` → 405 (or WAF block); `/provider.sqlite`, `/payments.json`, `/facilitator-evidence.jsonl`, `/%2e%2e/` → 404 | as stated | **OWNER ONLY** |
| V-6 | on the host: `ss -ltnp` | only `127.0.0.1`/`::1` listeners; no `0.0.0.0`; no MCP-over-HTTP or terminal proxy | owner, or an agent if granted shell read access |
| V-7 | `systemctl restart payg-demo` and reboot test | both units come back; dashboard healthy; (A-2(a)) rentals survive | **OWNER ONLY** |
| V-8 | kill switch drill: disable the public hostname | `payg.egpivo.dev` no longer reaches the dashboard; re-enable | **OWNER ONLY** |

---

## 13. Proposed ADR draft (not accepted)

### ADR-CF5 — Demo/Staging runs the Node runtime behind Cloudflare Tunnel
- Status: **Proposed** (D-15 decided by the owner 2026-12-27; this ADR is not yet accepted).
- Decision: the CF-6 Demo/Staging deployment runs the existing Node runtime (`payg:up`) on the Orca server. Cloudflare provides DNS (`payg.egpivo.dev` only), TLS at the edge, a named tunnel and Access. The only public origin is the read-only dashboard on `127.0.0.1:8790`, behind an Access Allow policy; every other service stays on loopback. No remote MCP in this step; stdio MCP is never exposed. MOCK only, enforced by the code refusals and a preflight refusal check. Secrets (the tunnel token) are owner-managed and never readable by agents. The Workers implementation (CF-2 to CF-5) remains a local, tested target and needs its own gate to be deployed.
- Consequences: D-10 and D-11 are superseded for CF-6 (Access with individual e-mail identities, no shared login, owner only at first; one MOCK renter dataset behind it); D-13 is decided as persistent state with an explicit reset (A-2); ADR-A1 is unaffected (MCP stays agent-side); ADR-CF3's "no public route to providers" holds through loopback binding and a single-origin ingress.

---

## 14. Safety declaration for this task

(For the plan as first written, PR #53. CF-6a has its own declaration in its PR; it updated this file for the owner decisions of 2026-12-27.)

- Documentation only: this file is the only change.
- No deploy, no Cloudflare account, API, DNS, Access, WAF or tunnel action; `cloudflared` not installed or run. Network use: `git push` of this feature branch and the Draft PR.
- No TestNet, no MainNet, no wallets, keys, tokens or secrets created or handled.
- `apps/rental-mcp/src/payments/`, GuardedSigner and the security tests are unchanged.
- `docs/product/task-015-cloudflare-design.md` and the existing ADRs are unchanged; §1.4 lists the edits they need, §13 is a Proposed draft.
