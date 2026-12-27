# CF-6a: persistent MOCK runtime for the Orca host (local preparation)

Status: **implemented, local only, MOCK only** (Task 015 CF-6a). This is the host-side preparation for the
[CF-6 Cloudflare Tunnel plan](cf6-tunnel-deployment-plan.md). Nothing here creates a tunnel, installs
`cloudflared`, touches DNS, Access or the Cloudflare account, or enables TestNet/MainNet. Payments stay
**MOCK**; Gate E1 is not authorized.

It closes plan blockers **B-1** (persistence), **B-2** (dashboard Host/Origin under the planned ingress,
verified locally), **B-3** (process supervision on WSL2: scripts, templates and owner commands; the owner
installs them) and **B-4** (MOCK preflight refusal check).

## 1. Commands

| Command | What it does | Exit codes |
|---|---|---|
| `npm run payg:preflight` | MOCK preflight refusal check (§3). Starts nothing | `0` pass · `3` safety refusal · `75` transient (port in use, runtime running) |
| `npm run payg:serve` | preflight, then the persistent runtime (§2). Foreground; SIGTERM/SIGINT/SIGHUP stop it | `0` stopped by signal · `1` crash (a child died, dashboard hung, start failed) · `3`/`75` refused, nothing started · `5` dashboard not MOCK |
| `npm run payg:health` | the plan's §6 local health check: `/api/policy` answers `"mode":"MOCK"` | `0` healthy · `1` not |
| `npm run payg:reset -- --confirm-reset-mock-demo [--purge]` | safe demo reset (§5) | `0` done · `3` refused, nothing changed |
| `deploy/cf6/payg-supervise.sh` | supervisor without systemd: preflight → serve → restart on crash (§4.3) | `0` stopped by signal · `3`/`5` refused, stops |
| `deploy/cf6/payg-boot.sh` | boot entry for the supervisor with default paths (§4.3) | as above |

All of them need `PAYG_RUNTIME_DIR` (absolute, outside the checkout). `PAYG_RUNTIME_CONFIG` selects another
runtime config and is meant for tests only; the deployment config is [`config/cf6/runtime.json`](../../config/cf6/runtime.json).
Every outcome is one JSON line; no secret value is ever printed.

`npm run payg:up` is unchanged (temporary state, ephemeral ports, deleted on Ctrl+C) and stays the
developer command. Do not run both for the same OS user: the preflight refuses to start while a running
`payg:up` owns `~/.payg/profiles` or holds port 8790.

## 2. Persistent runtime (B-1, owner decision A-2)

`payg:serve` starts the same processes, entry points and MOCK settings as `payg:up` (mock facilitator,
four primitive providers with device simulators, the two composites, the `demo` dashboard, the `demo` and
`readonly` MCP profiles), with these differences:

| | `payg:up` | `payg:serve` |
|---|---|---|
| State | `mkdtemp`, deleted on stop | `PAYG_RUNTIME_DIR`, kept across stop, crash, `kill -9` and reboot; only `payg:reset` removes it |
| Ports | ephemeral (dashboard 8790) | fixed loopback ports from `config/cf6/runtime.json` (below) |
| Mock ledger | in memory | rebuilt from `facilitator-evidence.jsonl` on start, so MOCK payments settled before a restart stay confirmable |
| File modes | per component | `umask 077`: every file `0600`, every directory `0700`; the preflight refuses anything wider |
| Orphans | n/a | every child loads `parent-watch.mjs` and stops itself within ~1–2 s if `payg:serve` dies |
| Lock | profile pid | `run/serve.json` (pid + `/proc` start time): one runtime per directory; a stale lock after `kill -9` is ignored |
| A child dies | keeps running degraded | whole runtime stops, exit 1, the supervisor restarts it |
| Hung dashboard | n/a | 3 failed MOCK health checks (every 20 s) → stop, exit 1, restart |
| Post-check | n/a | dashboard must answer `"mode":"MOCK"` after start, else everything stops (exit 5, `CF6_MODE_NOT_MOCK`) |

Fixed ports (all `127.0.0.1`; only 8790 is ever named by the tunnel ingress):

| Port | Service |
|---|---|
| **8790** | dashboard (`demo` profile), GET only |
| 8800 | mock facilitator + mock algod/indexer |
| 8801 / 8802 | venue provider / device |
| 8803 / 8804 | av provider / device |
| 8805 / 8806 | livestream provider / device |
| 8807 / 8808 | ads provider / device |
| 8811 | composite `event-production` |
| 8812 | composite `media-campaign` (the customer target) |

Runtime directory layout (`PAYG_RUNTIME_DIR`, never inside the checkout, never served):

```
.payg-runtime                 marker (no secret); reset refuses a directory without it
state/                        everything a reset moves away
  providers/<id>/             provider.json, provider.sqlite (+ -wal/-shm)
  composites/<id>/            composite.json, composite.sqlite, .orchestration, .orchestration.key (0600)
  customers/{demo,readonly}/  MCP homes: secrets.json, payments.json, policy.json, DEMO_POLICY.txt
  evidence/                   facilitator-evidence.jsonl, network-guard.jsonl
logs/                         one append-only log per process (+ serve.log, reset.log); >10 MiB rotated once at start
run/serve.json                lock of the running payg:serve
archive/<timestamp>/state/    state moved aside by payg:reset
```

What survives a restart: rentals and their composition at every level, MOCK payment evidence and the mock
ledger, the renter identities (renterKeys), payment journals, composite sealed keys. What does not: the
per-start introspection secrets (they only authenticate live loopback calls and are never stored) and the
in-memory state of the device simulators (simulated hardware restarts "cold"). Holds and rentals whose time
ran out while the runtime was down are left to the existing provider and composite reconcilers when they
start; the drill (§8) checks that a rental, its payment evidence and the renter identity survive.

The MCP stays agent-side and stdio-only (ADR-A1, owner decision A-1: no remote MCP). Agents on the host use
the plugin launcher with the profiles `payg:serve` writes to `~/.payg/profiles` (removed on stop, rewritten on
start). An MCP keeps its ephemeral MOCK signing key per process; nothing is persisted for signing.

## 3. MOCK preflight (B-4)

[`apps/e2e/src/cf6/preflight.ts`](../../apps/e2e/src/cf6/preflight.ts). It runs before **any** process
starts (`payg:serve` runs it first; the systemd unit also runs it as `ExecStartPre`; the supervisor runs it
before every start). It inspects the resolved runtime plan, which is exactly what `payg:serve` then starts,
through the same functions the services use, plus the calling environment and the files on disk:

| Code | Refused when |
|---|---|
| `CF6_LIVE_SETTING_PRESENT` | any of `PAYG_LIVE_ACK`, `PROVIDER_LIVE_SETTLEMENT`, `PROVIDER_LIVE_ACK`, `PAYG_KEYSTORE`, `PAYG_UNLOCK_FD`, `PAYG_UNLOCK_FIFO`, `PAYG_PAYER_ADDRESS`, `PAYG_ALGOD_URL`, `PAYG_INDEXER_URL`, `FACILITATOR_URL`, `ALGOD_URL`, `INDEXER_URL` is set; `PAYG_PAYMENT_MODE` is anything but `mock`; any variable holds a Gate E1 ack; the runtime config's `mode` is not `mock`; a profile in `~/.payg/profiles` is not MOCK |
| `CF6_LIVE_ENDPOINT_PRESENT` | any variable names a real network/node provider (`algonode`, `nodely`, `mainnet`, …) or a PAYG/provider/facilitator/algod/indexer/x402 variable holds a non-loopback URL |
| `CF6_SIGNER_NOT_MOCK` | signing material or chain credentials in the environment (`*MNEMONIC*`, `*SEED*`, `*PRIVATE_KEY*`, `*SIGNER*`, `*KMD*`, `ALGOD_TOKEN`, `*WALLET*`, `*PASSPHRASE*`, `*KEYSTORE*`); the MCP profiles or the dashboard would not resolve (rental-mcp `loadConfig`) to MOCK with no live settings and no payer; the plugin launcher no longer pins `PAYG_PAYMENT_MODE=mock`; a composite's settlement (its payer) is not `mock` |
| `CF6_SETTLEMENT_NOT_MOCK` | a provider (rental-server `providerSettlementEndpoints`) or composite (`settlementEndpoints`) would resolve to anything but MOCK settlement against the planned loopback mock facilitator; a non-loopback bind host; the drill-only settle hold |
| `CF6_PROVIDER_NOT_MOCK` | a provider/composite is not one of the reviewed `config/providers/*.example.json` / `config/composites/*.example.json`, fails its schema, contains an `https://` URL, a key reference or a non-loopback URL, names a component outside the topology, or conflicts with another provider |
| `CF6_KEYSTORE_PRESENT` | a keystore-like file (name or encrypted-keystore content) in the runtime directory (incl. archives), `~/.payg`, `~/.payg-rental` or an MCP home |
| `CF6_DATA_DIR_UNSAFE` | runtime directory relative, inside (or containing) the checkout, `/` or `$HOME`, a symlink, not owned by the user, not `0700`, non-empty without the marker, or holding any group/other-accessible entry |
| `CF6_DASHBOARD_BINDING` | dashboard not on `127.0.0.1`; `PAYG_DASHBOARD_HOST`/`PAYG_DASHBOARD_PORT` contradict the plan; with the deployment config, dashboard not on 8790 |
| `CF6_PORT_CONFLICT` | two services planned on one port |
| `CF6_PORT_IN_USE` *(transient)* | a fixed port is taken |
| `CF6_ALREADY_RUNNING` *(transient)* | another `payg:serve` holds the lock, or a running PAYG process owns the profiles |

Tests: [`apps/e2e/test/cf6a-preflight.test.ts`](../../apps/e2e/test/cf6a-preflight.test.ts) proves each refusal on
its own against a clean baseline that passes, that a refused `payg:serve` exits 3 without creating the runtime
directory, writing a profile or starting a process, that the supervisor stops on a safety refusal, and that no
secret value appears in a report.

## 4. WSL2 lifecycle (B-3): owner-run commands

Agents do not install services, edit `/etc/wsl.conf` or create scheduled tasks. The owner runs the commands
below. Neither option has been executed on the real host by an agent; option B's supervisor is exercised by
the test suite (kill -9 → restart, SIGTERM → clean stop). The systemd unit is a template: this agent sandbox
has no systemd (PID 1 is not systemd), so the unit could not be loaded here.

### 4.1 Option A (recommended): systemd in WSL, dedicated `payg` user

In the WSL distro (sudo):

```bash
# A1. Enable systemd in WSL (merge into an existing /etc/wsl.conf by hand if it has a [boot] section).
printf '[boot]\nsystemd=true\n' | sudo tee -a /etc/wsl.conf
```

In Windows PowerShell: `wsl.exe --shutdown`, then open the distro again and check `ps -p 1 -o comm=` prints `systemd`.

```bash
# A2. Service user, reviewed checkout, profiles directory. Node >= 22.13 must be installed system-wide
#     (e.g. /usr/bin/node); a node under another user's ~/.nvm is not readable by payg.
sudo useradd --system --create-home --home-dir /home/payg --shell /usr/sbin/nologin payg
sudo -u payg git clone <repository URL> /home/payg/payg-agentic-rentals
sudo -u payg git -C /home/payg/payg-agentic-rentals checkout <reviewed commit>
sudo -u payg bash -c 'cd /home/payg/payg-agentic-rentals && npm ci --no-audit --no-fund'
sudo -u payg mkdir -p -m 700 /home/payg/.payg

# A3. Preflight by hand as payg (plan step O-8): must pass, and must refuse a planted live setting.
sudo -u payg env -i PATH=/usr/bin:/bin HOME=/home/payg PAYG_RUNTIME_DIR=/var/lib/payg-demo \
  bash -c 'cd /home/payg/payg-agentic-rentals && npm run -s payg:preflight'; echo "exit $?"        # exit 0
sudo -u payg env -i PATH=/usr/bin:/bin HOME=/home/payg PAYG_RUNTIME_DIR=/var/lib/payg-demo PAYG_PAYMENT_MODE=live \
  bash -c 'cd /home/payg/payg-agentic-rentals && npm run -s payg:preflight'; echo "exit $?"        # exit 3

# A4. Install the unit from the template (no secret in it) and start it.
sed -e 's#@REPO@#/home/payg/payg-agentic-rentals#g' -e 's#@USER@#payg#g' -e 's#@NODE_DIR@#/usr/bin#g' \
  /home/payg/payg-agentic-rentals/deploy/cf6/payg-demo.service | sudo tee /etc/systemd/system/payg-demo.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now payg-demo.service

# A5. Check.
systemctl status payg-demo.service --no-pager
journalctl -u payg-demo.service -n 50 --no-pager            # look for "payg.ready" with "mode":"MOCK"
curl -s -H 'Host: 127.0.0.1:8790' http://127.0.0.1:8790/api/policy   # "ok":true,"mode":"MOCK"
```

Operate: `sudo systemctl restart payg-demo` · `sudo systemctl stop payg-demo` (state kept) · logs in
`journalctl -u payg-demo` and `/var/lib/payg-demo/logs/`. Reset: §5 as the `payg` user with
`PAYG_RUNTIME_DIR=/var/lib/payg-demo`, unit stopped.

### 4.2 Keep WSL running and start it at boot (both options)

WSL stops a distro when no Windows process uses it, and starts only when something calls `wsl.exe`. A
scheduled task that keeps one `wsl.exe` attached does both. In PowerShell, as the Windows user that owns the
distro (`wsl.exe -l -v` shows the name):

```powershell
$distro   = "<Distro>"
$action   = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\wsl.exe" -Argument "-d $distro --exec /bin/sleep infinity"
$trigger  = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName "PAYG WSL keepalive" -Action $action -Trigger $trigger -Settings $settings -Description "Keeps the WSL distro running for payg-demo.service"
```

`-AtLogOn` needs the Windows user to log in after a reboot (enable Windows automatic sign-in if the host must
come back unattended). Starting before any login (`-AtStartup` with "run whether user is logged on or not")
depends on the installed WSL version; if the owner uses it, verify it with a real reboot (plan step V-7).
Remove with `Unregister-ScheduledTask -TaskName "PAYG WSL keepalive"`.

### 4.3 Option B (weaker): no systemd, the owner's own user

Use only if systemd in WSL is not wanted. It runs as the owner's own user, so the preflight also refuses to
start if that user has a keystore in `~/.payg` or `~/.payg-rental` (move it elsewhere first; it must never
be in the runtime's reach). Try it in a terminal first:

```bash
cd <repo> && deploy/cf6/payg-boot.sh      # runtime in ~/.local/state/payg-demo, log in ~/.local/state/payg-supervise.log
```

Then start it at logon instead of the keepalive task of §4.2 (the supervisor stays attached, which also keeps
WSL running):

```powershell
$distro  = "<Distro>"
$action  = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\wsl.exe" -Argument "-d $distro --exec /bin/bash -l <repo>/deploy/cf6/payg-boot.sh"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName "PAYG demo supervisor" -Action $action -Trigger $trigger -Settings $settings
```

(`bash -l` loads the login profile, so a `node` from nvm is on `PATH`.) Stop: `pkill -TERM -f deploy/cf6/payg-supervise.sh`
in WSL (it stops `payg:serve`, which stops every child). Restart on crash: built in. Restart after a reboot:
only after the logon that triggers the task.

## 5. Safe demo reset

```bash
# 1. Stop the runtime first (reset refuses while it runs or while any fixed port is in use).
sudo systemctl stop payg-demo                       # option A   (option B: pkill -TERM -f deploy/cf6/payg-supervise.sh)
# 2. Reset (as the service user; PAYG_RUNTIME_DIR as in the unit).
PAYG_RUNTIME_DIR=/var/lib/payg-demo npm run -s payg:reset -- --confirm-reset-mock-demo
# 3. Start again: a fresh, empty MOCK demo (new renter identities, no rentals).
sudo systemctl start payg-demo
```

Default: `state/` is **moved** to `archive/<timestamp>/state/` (undo: stop, move it back). `--purge` deletes
`state/` and `archive/` instead. Reset refuses (exit 3, nothing changed) without the confirmation flag, if the
directory lacks the `.payg-runtime` marker, is a symlink, not owned by the user, overlaps the checkout, `/` or
`$HOME`, or if the runtime is running. Logs are kept and the reset is recorded in `logs/reset.log`.

Backup (optional, owner): stop the runtime, then `tar -C /var/lib -czf /var/backups/payg-demo/$(date +%F).tgz payg-demo`
(`umask 077`; MOCK data only, but the MCP homes hold renterKeys: same care as the runtime directory).

## 6. Dashboard Host/Origin under the planned ingress (B-2)

Verified locally with a tunnel emulator ([`tunnel-emulator.ts`](../../apps/e2e/src/cf6/tunnel-emulator.ts)) that
forwards like the planned ingress rule (browser `Host: payg.egpivo.dev` rewritten by `httpHostHeader:
127.0.0.1:8790`, Cloudflare headers `Cf-Connecting-Ip`, `X-Forwarded-*`, `Cf-Ray`, `Cf-Access-Jwt-Assertion`
and the `CF_Authorization` cookie added). Result (test `cf6a-persistent`, phase R3):

| Request through the emulated ingress | Status |
|---|---|
| `/`, `/index.html`, `/app.js`, `/present.js`, `/app.css`, `/api/policy`, `/api/rentals?limit=5`, `/api/rentals/<id>/payments` | **200**, `"mode":"MOCK"` |
| `POST /api/rentals`; direct `POST/PUT/PATCH/DELETE/HEAD/OPTIONS` | **405** |
| `/provider.sqlite`, `/payments.json`, `/secrets.json`, `/facilitator-evidence.jsonl`, `/.payg-runtime`, `/state/…`, `/logs/serve.log`, `/%2e%2e/…`, `/../package.json` | **404** |
| same ingress **without** the Host rewrite | **403** `FORBIDDEN_HOST` (so `httpHostHeader` is required) |
| `Origin: https://payg.egpivo.dev` | **403** `FORBIDDEN_ORIGIN` (fails closed) |

So no dashboard code change is needed. The page's own requests are same-origin `GET`s (a module script and
`fetch()` without custom headers), for which browsers send no `Origin` header. If a real browser behind
Access ever sends one, the dashboard fails closed (403, page does not load; never more access); the fix would
then be an allow-listed public origin, as a separate change. This last point needs a real browser through the
real tunnel: plan step **V-4** (owner).

## 7. Recovery runbook

| Situation | What happens / what to do |
|---|---|
| a child crashes or is killed | `payg:serve` stops everything, exit 1; systemd / the supervisor restarts it after 5 s (backoff to 300 s on repeated fast failures) |
| the dashboard hangs | 3 failed health checks → same as above |
| `payg:serve` is killed (`kill -9`, OOM) | children stop themselves within ~2 s; the supervisor restarts; the stale lock is ignored |
| restart finds a port still busy | preflight exit 75, retried after 5 s |
| preflight safety refusal (exit 3) or non-MOCK dashboard (exit 5) | **not** retried; the unit/supervisor stops. Read the `payg.preflight` line (`journalctl -u payg-demo` or the supervisor log), fix the cause, start again |
| WSL / Windows reboot | the scheduled task starts WSL; systemd starts `payg-demo` (option A) or the task starts the supervisor (option B); state is kept |
| corrupted state | stop, `payg:reset` (archive) or restore a backup, start |
| `SECRETS_LOCK_STALE` from an MCP | no MCP for that home may run; remove `<home>/secrets.lock` (existing procedure) |

## 8. Validation

- `npm test` includes `cf6a-preflight` (each refusal), `cf6a-persistent` (R1–R5, R10), `cf6a-recovery` (R6–R7) and
  `cf6a-supervisor` (R8–R9), all with real processes on loopback, MOCK only.
- Drill by hand (temporary HOME and runtime directory, free ports; `--deploy-ports` uses 8790/88xx):
  `node --no-warnings=ExperimentalWarning --import tsx apps/e2e/src/cf6/recovery-check.ts`
  - R1 start, loopback-only listeners, private files · R2 MCP rental through the plugin launcher · R3 dashboard GET-only, Host/Origin, emulated ingress, no file exposure · R4 SIGTERM · R5 restart keeps rental, payment evidence, renter identity, mock ledger · R6 `kill -9` of `payg:serve` · R7 `kill -9` of a child · R8 supervisor restart + clean stop · R9 reset · R10 hung dashboard
