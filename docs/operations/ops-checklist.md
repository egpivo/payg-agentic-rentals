# Operations checklist (owner)

Status: checklist only. Nothing in this file was run against GitHub billing, Cloudflare, DNS or Access by an
agent. Every action marked **owner** is done by the owner (`egpivo`) on their own machine or in their own
browser session. Agents never hold deployment credentials, never run `wrangler login` / `deploy` /
`rollback` / `secret` (the only automated deploy is the owner-approved `Deploy payg-staging` workflow, §2), never change billing or repository settings, and never read keys or keystores.
Payments stay **MOCK**; Gate E1 is not authorized.

Related: [`cf6w-workers-deploy.md`](cf6w-workers-deploy.md) (Workers staging, §6 rollback),
[`cf6a-local-runtime.md`](cf6a-local-runtime.md) (host runtime, WSL2, reset).

## 0. GitHub Actions minutes (CI blocked since 2026-12-27 07:01 UTC)

**Symptom.** Every CI run since run `52072353413` (main, PR #55 merge, 2026-12-27T07:01:47Z) fails in
6–20 s with the annotation *"The job was not started because recent account payments have failed or your
spending limit needs to be increased."* No step runs (the job has 0 steps). The last green run is
`52069321907` (06:32 UTC the same day).

**What the read-only API shows** (`gh` as `egpivo`, 2026-12-27):

| Check | Result |
|---|---|
| `gh repo view --json visibility` | `PRIVATE`, so Actions consumes the account's included minutes |
| `GET /repos/egpivo/payg-agentic-rentals/branches/main/protection` | 403 *"Upgrade to GitHub Pro or make this repository public"*: the account is on **GitHub Free** (2,000 Linux minutes per month for private repos; with no budget the overage limit is $0) |
| `GET /repos/.../actions/permissions` | `enabled: true`, `allowed_actions: all` (Actions is not disabled) |
| `GET /users/egpivo/settings/billing/{actions,usage,usage/summary}` | 404, needs the `user` token scope; the scope was **not** added (that changes a credential) |
| Runs of this repo since 2026-12-17 (284 runs) | ≈ 1,540 billed job minutes (each run rounded up): `push` ≈ 985 min, `pull_request` ≈ 431 min of wall time |
| Other private `egpivo` repos, December | ≈ 245 more minutes (largest: `longtail-exit-radar` ≈ 120, `onchain-research-data` ≈ 70) |
| A green run (PR #55) | ≈ 12.5 min, of which `npm test` ≈ 11.4 min |

**Most likely cause:** the account's included Actions minutes for the current billing cycle are used up
(≈ 1,785 measured, the rest probably from runs before December in the same cycle or from rounding), and the
spending limit / budget for Actions is $0. A failed payment gives the **same** annotation, so the owner must
confirm which one it is.

**Owner checks (github.com, signed in as `egpivo`):**

1. Settings → Billing and licensing → Overview / Usage: Actions minutes used vs included, and the date the
   cycle resets.
2. Settings → Billing and licensing → Budgets and alerts: the Actions budget (is it $0, and does it stop usage).
3. Settings → Billing and licensing → Payment information: a payment method on file, any failed payment.

**Options** (choose one or more; none is done by an agent):

| Option | Effect | Cost / trade-off |
|---|---|---|
| A. Wait for the cycle reset | CI comes back at the reset date | No CI on merges until then |
| B. Raise the Actions budget (needs a valid payment method) | Unblocks at once | Linux overage is billed per minute; a green run is ≈ 13 min |
| C. Fix a failed payment | Unblocks if that was the cause | — |
| D. Make the repository public | Actions on standard runners is free for public repos | Publishes all history (owner e-mail in config, design docs, audits); review first. Not recommended without that review |
| E. Upgrade to Pro | 3,000 minutes, and branch protection for private repos | Monthly fee |
| F. Halve CI minutes (this PR) | See below | None for gates |

**F, the change in this PR.** Before it, `on: push: branches: ["**"]` plus `on: pull_request` ran the whole job
twice for every push to a branch with an open PR. Now: `push` only on `main`, `pull_request` for every PR,
`workflow_dispatch` for a branch without a PR, and a `concurrency` group that cancels a superseded run of the
same PR (never a run on `main`). Every step (typecheck, lint, build, Playwright, `npm test`, `npm audit`,
`git diff --check`) is unchanged. Expected saving: about half of PR-branch minutes. It does **not** unblock CI
by itself; CI on this PR cannot run until A, B, C or E.

Not done here, needs an owner decision: `npm test` takes ≈ 11.4 min against a 12 min step timeout and a
comment that still says "~3 min". Splitting it into parallel jobs would not save minutes (it adds setup per
job); speeding up the slowest suites would.

## 1. Cloudflare API token: expiry and revocation (owner)

- The deploy token belongs to the owner and lives only in the owner's shell or `wrangler login` session on the
  owner's machine, or in the `production` GitHub environment used by the owner-approved `Deploy payg-staging`
  workflow (`cf6w-workers-deploy.md` §5.3). It is never put in this repo, in `.env` files, in repository-level
  Actions secrets, or in an agent's environment.
  The staging preflight refuses a secret given a value in the config (`CF6W_SECRET_IN_CONFIG`); it does not
  look for `CLOUDFLARE_API_TOKEN` in the environment, so keeping it out of agent shells is a rule, not a check.
- If a scoped API token is used instead of `wrangler login` (always for the Actions deploy): least scope
  (template "Edit Cloudflare Workers", the owner's account only, zone `egpivo.dev` only; Workers Scripts:Edit
  and Workers Routes:Edit are what the deploy needs), an **expiry date**, and optionally a client IP filter
  (not for the Actions token: GitHub runner IPs vary).
- Calendar: a reminder a week before the token expires. On expiry `wrangler deploy` fails with an auth error;
  the running Worker is not affected.
- Revoke (dashboard → My Profile → API Tokens → Roll / Delete) when: a deploy session is over and the token is
  not needed, the machine is shared or lost, or the token may have been printed, pasted or logged. After
  `wrangler login`: `wrangler logout` on shared machines.
- After revocation: check the Worker still serves (`/healthz` behind Access); revocation does not stop a
  deployed Worker.

## 2. Deployment credentials (owner)

- One holder: the owner. Agents prepare configs, preflights and runbooks; the owner runs every Cloudflare
  command (`cf6w-workers-deploy.md` §5).
- The Worker secrets `INTROSPECT_MASTER` and `COMPOSITE_SEAL_SECRET` are generated by the owner with
  `openssl rand` piped into `wrangler secret put`, never shown and never stored. Losing them only loses MOCK
  data (put new values).
- CI (`ci.yml`) never deploys and holds no Cloudflare secret. The only deploy job is `Deploy payg-staging`
  (`.github/workflows/deploy.yml`, owner decision 2027-01): manual `workflow_dispatch` only, every run waits for
  the owner's approval in the `production` environment, and `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`
  exist only as secrets of that environment. It deploys `payg-staging` only and never runs `wrangler secret`.
  Its smoke step is advisory (the WAF answers GitHub runner IPs with 403; owner decision 2027-01-01: keep the
  WAF); only the preflight and `wrangler deploy` fail the run. After each deploy, run the authoritative smoke
  check from Orca. Setup, trigger, approval, smoke check and rollback: `cf6w-workers-deploy.md` §5.3.
- Check `wrangler secret list` shows only the two names after any deploy.
- TestNet keystores (Gate E1, not authorized) are out of scope here; see `testnet-live-procedure.md`.

## 3. WSL2 host: restart and clock (owner)

- Restart: `wsl.exe --shutdown` from PowerShell, then reopen the distro. With systemd (option A in
  `cf6a-local-runtime.md` §4.1) `payg-demo` starts by itself; with the scheduled keepalive task (§4.2) WSL
  starts at Windows boot. Verify with `npm run -s payg:health` or `journalctl -u payg-demo -n 50`.
- Before a Windows restart: `sudo systemctl stop payg-demo` (clean stop; a hard stop is also recovered, §7 of
  that file).
- **Clock.** The host's wall clock runs about **4 % fast** and `CLOCK_REALTIME` is stepped back about every
  32 s (≈ 0.4–1.4 s, sometimes ±6 s). The owner accepted this for the MOCK demo. Effects: DO alarms and
  hold/rental expiry fire on wall time, so local MOCK timings can be off by seconds; tests that cross clocks are
  written for it (#54). Never use this host's wall clock as evidence of a chain-time window (P27, Task 005.4.1: chain
  rounds close windows).
- Current clocksource (read on 2026-12-27): `hyperv_clocksource_tsc_page` (available: `tsc`,
  `hyperv_clocksource_tsc_page`, `hyperv_clocksource_msr`, `acpi_pm`). If the drift needs fixing later, the
  owner can try in `%UserProfile%\.wslconfig`:

  ```ini
  [wsl2]
  kernelCommandLine = clocksource=tsc tsc=reliable
  ```

  then `wsl.exe --shutdown` and check `cat /sys/devices/system/clocksource/clocksource0/current_clocksource`
  and `date` against a reference for a few minutes. Revert by removing the line. Not tried by an agent.

## 4. SQLite and journal persistence

- Host runtime (`payg:serve`): everything under `PAYG_RUNTIME_DIR` (`/var/lib/payg-demo` for option A),
  layout in `cf6a-local-runtime.md` §2: provider and composite SQLite DBs (with `-wal`/`-shm`), MCP homes
  (`secrets.json`, `payments.json` payment journals), facilitator evidence JSONL. All `0600`/`0700`; the
  preflight refuses wider modes.
- WAL files belong to their DB: never copy a `.sqlite` without its `-wal`/`-shm` while the runtime runs.
- Workers staging: state is in Durable Objects (SQLite-backed, migrations `v1`, `v2`). There is no export
  path in this repo; it is MOCK data and may be lost on a Worker delete.

## 5. Backup and recovery (owner)

- Backup: stop the runtime, then
  `umask 077; tar -C /var/lib -czf /var/backups/payg-demo/$(date +%F).tgz payg-demo`, then start it again.
  The archive holds renterKeys (MOCK), so treat it like the runtime directory. Keep a few; delete old ones.
- Restore: stop, move the current `state/` aside (or `payg:reset`, which archives it), untar the backup into
  place, keep owner and modes, start, `payg:health`.
- Reset to an empty demo: `cf6a-local-runtime.md` §5 (archives by default; `--purge` deletes).
- After a restore, holds and rentals that expired while down are settled by the reconcilers at start; check the
  dashboard and `logs/serve.log`.

## 6. Cloudflare rollback (owner)

- List: `wrangler deployments list --config apps/cloudflare/wrangler/staging/wrangler.jsonc`. Roll back with
  `wrangler rollback <version-id> --config ... --message "rollback: <reason>"`.
- A rollback does not undo DO migrations or secrets. **Migration `v2` (`DemoRenterDO`) may block a rollback to
  `aee2fba4`**, the version from before `v2`. If Cloudflare refuses it: switch the demo renter off
  (`PAYG_DEMO_DATA=0`, reviewed change, preflight, deploy), or detach the hostname
  (`cf6w-workers-deploy.md` §6). Do not try to delete a migration by hand.
- Record every deployed version id and the commit it came from (first deploy: `aee2fba4` = `7986a7b`). A run of
  `Deploy payg-staging` writes both (and the bundle sha256) to its job summary.
- Rollback is always done by the owner locally; the Actions workflow only deploys forward.
- After any rollback or redeploy: verify as in O-8 (`cf6w-workers-deploy.md` §5) and that only the two secret
  names exist. After an Actions deploy, the authoritative smoke check is the one run from Orca
  (`cf6w-workers-deploy.md` §5.3), not the runner's advisory step.

## 7. Open questions for the owner

1. Is the CI block the used-up Free quota with a $0 budget, or a failed payment (§0 checks 1–3)? When does the
   cycle reset?
2. Which option: wait, raise the budget, Pro, or (after a content review) a public repo?
3. `npm test` is close to its 12 min step timeout; raise the timeout or invest in faster suites?
4. Try the `.wslconfig` clocksource change, or keep accepting the drift?
