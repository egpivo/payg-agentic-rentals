# TestNet readiness report: one complete real Algorand TestNet rental

Date: 2026-12-27. Base: `main` at `4ed06a9`. Type: read-only review of code and docs. No keystore, key, passphrase, journal or secrets store was read. Nothing was funded, opted in, signed or submitted, and no algod, indexer or facilitator was contacted. This report does not authorize any live step and does not change `docs/operations/testnet-live-procedure.md`, so the Gate E1 ack is unchanged.

## Verdict

**One complete single-provider rental has already run on Algorand TestNet** (2026-12-26, owner-run, PR #45 `345248a`). In that run the rental went reserve → keystore-signed USDC payment → chain-verified ACTIVE → operate → release, and the transaction can be checked on a public explorer. One check failed: the customer settlement label stayed `testnet_pending` instead of `testnet`. Procedure §8 lists that as an abort condition. The cause was the MCP indexer client rejecting `next-token`. PR #46 (`de87ac2`) fixed it. A read-only re-read then produced the label `testnet` from the published record. The live MCP itself has not produced that label yet.

So the rental can be demonstrated, and it has been. What has **not** happened yet is a run on current `main` that passes every §8 condition from start to finish. That needs one more owner-run rental. The accounts, opt-ins and funds from E1 can be reused, so it is a short run.

## What already exists

| Area | Status | Where |
|---|---|---|
| Gate E1 procedure | Written. Its SHA-256 `22d5bd4c…8527` is pinned in the code lock; the file has not changed since `9a2cc9e` | `docs/operations/testnet-live-procedure.md`, `packages/rental-domain/src/gate-e1.ts` (ack `gate-e1:testnet:22d5bd4cb2fce45b`), pin test `apps/rental-mcp/test/testnet-slice-014a.test.ts` |
| Phase A live wiring (offline-verified) | Merged | PR #39 `9a2cc9e`: `PAYG_PAYMENT_MODE=live` + ack, keystore backend behind the unchanged GuardedSigner/PaymentCoordinator, FIFO unlock, allow-list network guard, `PROVIDER_LIVE_SETTLEMENT=testnet`, `testnet`/`testnet_pending` labels |
| Payer and provider accounts | Created by the owner on their Mac, outside the repo. Both keystores were checked by an operator script (AES-256-GCM, scrypt 2^17, decrypts to the address, wrong passphrase refused) | Audit log "Gate E1-1" (`65113d1`, PR #43). payer `JJKAINRZ…XEXUA`, provider `YB4JVEWA…BIRQ` |
| Keystore tooling | `keystore-create.ts` prints only address and network. The passphrase is entered at a no-echo prompt | `apps/rental-mcp/src/cli/keystore-create.ts`, `apps/rental-mcp/src/payments/keystore.ts` |
| Approved endpoints | algod `testnet-api.algonode.cloud`, indexer `testnet-idx.algonode.cloud`, facilitator `facilitator.goplausible.xyz` | Audit log "Gate E1-1" |
| Facilitator capability | E1-pre PASS (TestNet `exact`, x402 v2, `feePayer` advertised). E1-4 confirmed that sponsorship really happens: fee payer `ZMFK2OI7…` paid 2000 µALGO for the group, and the payer's fee was 0 | `docs/operations/evidence/e1-pre/` (PR #40 `574a121`), `docs/operations/evidence/e1/payment-group.json` |
| USDC opt-in (ASA 10458941) | Done for both accounts (rounds 70586929 and 70586947) through `asset_optin` → GuardedSigner → journal. The CLI said `unknown` after about 2 s. Re-running it recovered the journaled attempt without signing again | `apps/rental-mcp/src/cli/usdc-optin.ts`, evidence `optin-*-tx.json` |
| Funding | 10 ALGO for each account and 20 USDC for the payer. Both are above the procedure's ≤ 0.2 ALGO and ≤ 0.10 USDC limits and were recorded as deviations. After the run the payer had 19.95 USDC | Audit log "Gate E1-2 to E1-5", `balance-after-*.json` |
| Provider settlement | Manual x402 flow: inspect the signed bytes (network, asset, receiver, exact amount, no close/rekey) → facilitator verify → atomic claim to SETTLING → settle, never retried → bounded chain lookup → `matchesPayment` → ACTIVE | `apps/rental-server/src/payments.ts`, `service.ts:520-570`, `chain.ts` (genesis-pinned algod and indexer, read-only) |
| Activation only after verified settlement | Enforced. A facilitator success without a matching chain record leaves the rental UNKNOWN (HTTP 202, "Do not re-sign"). The live run shows `evidenceSource: chain`, round 70587431 | `service.ts` `awaitChainEvidence` / `confirmFromChain`, `mcp-rental-run.log` |
| On-chain verification (MCP side) | Fixed for Algonode's `next-token`: the answer is accepted only when exactly one transaction comes back and its id equals the queried txid | PR #46 `de87ac2`, `apps/rental-mcp/test/indexer-next-token.test.ts`, `docs/operations/evidence/e1/reread-after-fix/` |
| Idempotent retry and recovery | Tested offline only. A lost activation response in a new process recovers by txId with the same bytes and exactly one signature. The provider reconciler resolves by txId. Live, only the opt-in recovery has been exercised | `testnet-slice-014a.test.ts:501`, `apps/rental-server/src/reconciler.ts`, procedure §6a |
| Release evidence | `release_rental` → ENDED (`released`). `get_rental` and `get_payment_evidence` captured the journal history, the provider record and the explorer link | `docs/operations/evidence/e1/mcp-rental-run.log`, `MANIFEST.txt` (URL, time, status, SHA-256) |
| Public claim | README "Verified on Algorand TestNet" | PR #49 `4abcf2f` |

## Gaps

1. **No fully conforming run.** The live run ended with `testnet_pending`, which §8 treats as an abort. The `testnet` label has only been shown by re-reading the published record with the PR #46 code. The real `rental-mcp` has not produced it.
2. **The records are not up to date.** The audit log stops at "E1-4b / finding". Nothing records the PR #46 merge or the owner-approved read-only re-read. The roadmap has no rows for E1-1 to E1-5 or PR #46. Rows 009.1 and 009.2 still say NOT_STARTED, even though 009.1 (readiness) has in practice been done.
3. **§7 evidence is missing some items:** a redacted journal excerpt from `mcp:journal`, the provider's raw `PAYMENT-RESPONSE`, and a "before" balance. The before balance is partly covered by `live.ready usdc 20000000`.
4. **Live recovery drills (§6a) have not been run.** Restart recovery and reconciliation are tested offline only. Refunds stay recorded obligations, and no refund is ever submitted in this slice.
5. **Exposure does not match the procedure text.** The procedure caps exposure at 0.10 USDC, but the payer holds 19.95 USDC. Today the spending policy is the real limit (`maxPerTx` 50000, `maxPerDay` 200000).

## Remaining steps, in order

| # | Step | Who | Effort |
|---|---|---|---|
| 1 | Docs closeout: audit entry for the PR #46 merge and the read-only re-read; roadmap rows for E1-1 to E1-5 and PR #46; mark 009.1 done. Do not edit the procedure file, because that changes the ack | Agent | ~1 h, one docs PR |
| 2 | Owner decides the exposure question (Q1) and approves a "conforming re-run" (E1-6) of the unchanged procedure on `main` ≥ `de87ac2`, with the ack still `gate-e1:testnet:22d5bd4cb2fce45b` | **Owner only** | 10 min |
| 3 | Pre-run check on the operator's Mac: pull `main`, confirm the procedure SHA-256 still equals the pinned value, and confirm the existing opt-ins and balance (read-only). Optionally repeat the E1-pre `GET /supported`, because sponsorship is facilitator policy and can change | **Owner only** (live reads on the owner's machine). The agent can prepare a checklist | 15 min |
| 4 | Start the provider and device-sim (§4) and the MCP in live mode (§5). The owner unlocks through the FIFO. Steps 1–3 of the procedure are skipped because the accounts, funds and opt-ins already exist | **Owner only** | 10 min |
| 5 | One rental (§6): reserve → activate → operate → release → `get_payment_evidence`. Pass means the label is `testnet`, the provider shows `evidenceSource: chain`, there is one signature and one submission, and the payer's fee is 0 | **Owner only** (signs and submits) | 5 min |
| 6 | Capture §7 evidence: raw indexer responses with a MANIFEST of SHA-256 hashes, a redacted `mcp:journal` excerpt, `PAYMENT-RESPONSE`, balances before and after. The owner hands over files with no secret material | Owner runs the commands; the agent prepares the scripts and checklist beforehand | 30 min |
| 7 | Evidence PR under `docs/operations/evidence/e1-6/`, an audit entry, and updated README/roadmap (009.2 → verified for a single provider) | Agent | 1–2 h |
| 8 | Optional: one live recovery drill. Kill the MCP after `payment.signed`, restart it, and confirm it recovers with the same bytes. This needs its own owner approval and possibly a procedure revision, which means a new ack | Owner approves and runs it; the agent writes the plan | Owner ~1 h, agent ~2–3 h |

Minimum to a fully conforming demo: steps 1–7. That is about 1.5 h of owner time and 3 h of agent time, plus review.

## Risks

- **Facilitator policy.** GoPlausible can drop TestNet support or fee sponsorship at any time, and PAYG has no fallback facilitator. Re-checking `/supported` just before the run (step 3) reduces this risk.
- **Public endpoint behaviour.** The MCP's acceptance of `next-token` is tied to how Algonode answers today. If the indexer starts returning more than one result or different field shapes, the client fails closed (`unknown` → `testnet_pending`). That is safe but would abort the run again.
- **Ack drift.** Any edit to `testnet-live-procedure.md`, including a typo fix, changes the ack and needs a reviewed commit plus a new owner approval. Keep all changes in separate docs.
- **Operator ergonomics.** In E1 there was a 60 s MCP-client connect timeout while the MCP waited on the FIFO, and the opt-in CLI reported `unknown` after 2 s. Neither caused harm, but either can look like a failure in the middle of a run. Do not improvise: follow §6a.
- **Crash after signing.** The keystore backend's audit lives in-process only, so a crash with a signing claim open needs the owner to resolve it (`payment-authorization.md` §6a.2). Re-signing before `lastValid` has passed is not allowed.
- **Scope.** This covers one primitive provider only. Composite and recursive packages refuse live settlement. The Cloudflare Workers runtime is MOCK only, and nothing here makes the deployed staging site TestNet-capable.
- **Balance exposure.** The payer holds about 199 times the procedure's stated cap. TestNet USDC has no monetary value, but the written cap and reality disagree.

## Open questions for the owner

1. **Exposure:** should the payer's extra USDC be returned to the faucet or moved away before E1-6, or should the deviation be recorded and the policy limits treated as the binding cap?
2. Is the PR #45 run plus the PR #46 re-read enough for submission ("verified once, label fixed and re-read"), or is a conforming E1-6 run with the live MCP labelling `testnet` required?
3. Should E1-6 repeat the E1-pre `/supported` check?
4. Is a live recovery drill (step 8) in scope before submission, or do the offline tests suffice?
5. Should the agent do the docs closeout (step 1) now as a separate PR?

---

# E1-6 owner runbook: conforming TestNet re-run on current `main`

**STATUS: PLAN ONLY, NOT EXECUTED.** No agent has run, or may run, any step below. Every step marked **LIVE** needs the owner's explicit written approval for E1-6, recorded in `logs/development/task-001-audit.md` before the step runs. This runbook is a checklist on top of `docs/operations/testnet-live-procedure.md` and does not replace it. The procedure file stays unchanged, so the ack stays `gate-e1:testnet:22d5bd4cb2fce45b`.

Goal: one rental that passes every §8 condition, with the customer label reaching **`testnet`**. That label is the code's name for "settled". It is set only when the provider confirmed the payment and the MCP independently found the txId on the indexer. `apps/rental-mcp/src/cli/settlement-label.ts` defines no `testnet_settled` value. Any other label, including `testnet_pending`, means abort.

Where: the owner's Mac only, never the Orca container. The owner types every passphrase at the no-echo prompt or into the FIFO. Steps 1–3 of the procedure (accounts, funding, opt-ins) were done in E1 and are **not** repeated.

Placeholders: `$REPO` is the absolute path of the owner's clone. `$PAYER=JJKAINRZUJIYXIONO6LQMR5OIP7ZHF7T5X2CVMVDBNMFCORKD3UWQXEXUA`. `$PROVIDER=YB4JVEWAP3ORR63VPKMG6WGGW6SJGKUE3SCAGB3PQDO3IRNLIBLIBSBIRQ`. `$EV=$REPO/docs/operations/evidence/e1-6`.

## Decision first: the 19.95 USDC balance against the 0.10 USDC cap

The procedure says "USDC ≤ 0.10 to the payer… This is the maximum exposure of the run", and §8 aborts if "exposure would exceed 0.10 USDC". The payer holds 19.95 USDC.

**Proposal (recommended): cap the run's exposure with the spending policy, leave the balance where it is, and record a deviation.**
- The MCP cannot authorize anything the owner's `policy.json` refuses. It checks `maxPerTx`, `maxPerSession` and `maxPerDay` before signing (`payments/policy.ts`). With the values below, the most the run can spend is **0.10 USDC**, whatever the balance:
  - `maxPerTx` 50000: one rental.
  - `maxPerSession` 50000: one payment for this MCP process.
  - `maxPerDay` 100000: the daily ceiling, equal to the procedure cap.
- These limits are tighter than the procedure's §5 values (200000 for session and day). Record that, and the 19.95 balance, as deviations in the E1-6 approval entry.
- Why not move the money: PAYG has no outgoing-transfer tool other than a rental payment. Returning USDC would need a new signing CLI through GuardedSigner, which means a change to `payments/`. That is out of scope and needs its own review. Exporting a key to another wallet would break the keystore-only rule. Neither is proposed.
- Alternative for literal compliance: a fresh payer keystore funded with ≤ 0.10 USDC. This repeats E1-1 to E1-3 (new keystore, ALGO funding, opt-in, USDC funding), adds about four live steps and gives no extra safety for TestNet USDC. Not recommended.
- Later, optional: once a reviewed transfer CLI exists, return the excess to the faucet.

Owner decision needed: **[ ] policy cap and recorded deviation (recommended)** / **[ ] fresh payer** / **[ ] other**.

## E1-6.0 Approval (owner, no network)

1. Write the approval entry in the audit log. It names: E1-6, this runbook, the procedure SHA-256 `22d5bd4cb2fce45bd4bb364505dff3691c0ba670fea4e418ced07f391ef58527`, the `main` commit to be used, the date, the operator, the amount (50000), both addresses, the three approved endpoints, the exposure decision above, and which LIVE steps are approved: E1-6.2, E1-6.5, E1-6.6 and E1-6.7.

## E1-6.1 Prepare the checkout (owner, offline apart from git and npm)

```
cd "$REPO" && git checkout main && git pull --ff-only && git rev-parse HEAD
git merge-base --is-ancestor de87ac2 HEAD && echo "PR46 present"
shasum -a 256 docs/operations/testnet-live-procedure.md
npm ci
node --no-warnings=ExperimentalWarning --import tsx --test \
  apps/rental-mcp/test/testnet-slice-014a.test.ts apps/rental-mcp/test/indexer-next-token.test.ts
```

Must print:
- the commit hash, which you record;
- `PR46 present`;
- the hash `22d5bd4cb2fce45bd4bb364505dff3691c0ba670fea4e418ced07f391ef58527`;
- `found 0 vulnerabilities`;
- `# fail 0`.

**Abort if** the procedure hash differs (that means the ack changed: stop and re-review), PR #46 is missing, or any test fails.

## E1-6.2 Read-only pre-checks (owner) — **LIVE (network reads; approval required)**

These are GET requests only, to the approved hosts. Nothing is signed.

```
mkdir -p "$EV"
cap() { # cap <file> <url>: save raw body, append URL|UTC|status|sha256 to MANIFEST
  code=$(curl -sS -o "$EV/$1" -w '%{http_code}' "$2"); \
  echo "$2|$(date -u +%FT%TZ)|$code|$(shasum -a 256 "$EV/$1" | cut -d' ' -f1)" >> "$EV/MANIFEST.txt"; echo "$1 $code"; }
cap supported-before.json https://facilitator.goplausible.xyz/supported
cap params.json https://testnet-api.algonode.cloud/v2/transactions/params
cap balance-before-payer.json    "https://testnet-api.algonode.cloud/v2/accounts/$PAYER/assets/10458941"
cap balance-before-provider.json "https://testnet-api.algonode.cloud/v2/accounts/$PROVIDER/assets/10458941"
```

Each line must print status `200`. Then check:
- `supported-before.json` lists `"network":"algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe"` with `extra.feePayer`. Record the address; it was `ZMFK2OI7…A22AA` in E1.
- `params.json` has `"genesis-hash":"SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI="`.
- Both balance files contain `asset-holding` with `"asset-id":10458941` and `is-frozen` false. Payer amount ≥ 50000 (expected 19950000), provider amount expected 50000.

**Abort if** there is no TestNet `exact` entry or no `feePayer`, the genesis is wrong, either account is not opted in, or the payer amount is < 50000.

## E1-6.3 Fresh run state (owner, no network)

Use new directories so the E1 records stay untouched and the E1-6 evidence is clean.

```
mkdir -p ~/.payg-signer/e1-6/mcp-home && chmod 700 ~/.payg-signer/e1-6 ~/.payg-signer/e1-6/mcp-home
mkfifo -m 600 ~/.payg-signer/e1-6/unlock.fifo
umask 077; cat > ~/.payg-signer/e1-6/mcp-home/policy.json <<'JSON'
{ "version": 1, "maxPerTx": "50000", "maxPerSession": "50000", "maxPerDay": "100000",
  "allowedProviders": ["http://127.0.0.1:8402"], "allowedRecipients": ["YB4JVEWAP3ORR63VPKMG6WGGW6SJGKUE3SCAGB3PQDO3IRNLIBLIBSBIRQ"],
  "allowedAssets": [{ "network": "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe", "asaId": "10458941" }],
  "allowedNetworks": ["algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe"] }
JSON
ls -l ~/.payg-signer/e1-6/mcp-home/policy.json   # expect -rw-------
```

- There is no `assetOptIn` field: opt-ins stay denied.
- The limits follow the exposure decision. With the fresh-payer alternative, keep the §5 values.
- `allowedProviders` must equal the normalized `PAYG_PROVIDER_URL` exactly: `http://127.0.0.1:8402`, with no trailing slash (`config.ts` `normalizeProviderUrl`). Otherwise the MCP denies with `PROVIDER_NOT_ALLOWED` before signing. That is safe; fix the file and start again.

## E1-6.4 Start the provider and device (owner, terminals A and A2) — **LIVE (provider contacts algod, indexer and facilitator; approval required)**

```
# terminal A
cd "$REPO" && read -rs IS && export INTROSPECT_SECRET="$IS"; unset IS   # ≥16 random chars, typed, not saved
PROVIDER_ADDRESS=$PROVIDER DB_PATH=$HOME/.payg-signer/e1-6/provider.sqlite \
PROVIDER_LIVE_SETTLEMENT=testnet PROVIDER_LIVE_ACK=gate-e1:testnet:22d5bd4cb2fce45b \
FACILITATOR_URL=https://facilitator.goplausible.xyz ALGOD_URL=https://testnet-api.algonode.cloud \
INDEXER_URL=https://testnet-idx.algonode.cloud \
node --no-warnings=ExperimentalWarning --import tsx apps/rental-server/src/main.ts 2>&1 | tee ~/.payg-signer/e1-6/provider.log
# terminal A2 (same INTROSPECT_SECRET, entered the same way)
cd "$REPO" && INTROSPECT_SECRET=... RENTAL_SERVER_URL=http://127.0.0.1:8402 npm run start:device 2>&1 | tee ~/.payg-signer/e1-6/device.log
```

Must print `chain.identity_verified`, then `server.start` with `"settlement":"testnet"` on 127.0.0.1:8402. The device listens on 127.0.0.1:8403.

**Abort if** the provider exits with code 5 (chain identity not TestNet), the ack is refused, or it binds to anything other than loopback.

## E1-6.5 Start the MCP and unlock (owner, terminals B and C) — **LIVE (keystore unlock and chain reads; approval required)**

Configure the MCP client directly. The `payg-rentals` plugin launcher refuses live mode by design. Example `.mcp.json` entry for Claude Code, which holds no passphrase and no key:

```json
{ "mcpServers": { "payg-e1-6": {
  "command": "sh",
  "args": ["-c", "cd \"$REPO\" && exec node --no-warnings=ExperimentalWarning --import tsx apps/rental-mcp/src/main.ts"],
  "env": {
    "REPO": "<absolute repo path>",
    "PAYG_PAYMENT_MODE": "live", "PAYG_LIVE_ACK": "gate-e1:testnet:22d5bd4cb2fce45b", "PAYG_MCP_CAPABILITY": "reserve",
    "PAYG_PROVIDER_URL": "http://127.0.0.1:8402", "PAYG_DEVICE_URL": "http://127.0.0.1:8403",
    "PAYG_MCP_HOME": "/Users/<you>/.payg-signer/e1-6/mcp-home",
    "PAYG_ALGOD_URL": "https://testnet-api.algonode.cloud", "PAYG_INDEXER_URL": "https://testnet-idx.algonode.cloud",
    "PAYG_KEYSTORE": "/Users/<you>/.payg-signer/payer.keystore.json",
    "PAYG_PAYER_ADDRESS": "JJKAINRZUJIYXIONO6LQMR5OIP7ZHF7T5X2CVMVDBNMFCORKD3UWQXEXUA",
    "PAYG_UNLOCK_FIFO": "/Users/<you>/.payg-signer/e1-6/unlock.fifo" } } } }
```

- Every path must be absolute.
- E1 lost one start to the client's connect timeout, so start the client with a longer MCP start timeout, for example `MCP_TIMEOUT=180000 claude`. Unlock straight away.
- Terminal C: `read -rs P && printf '%s\n' "$P" > ~/.payg-signer/e1-6/unlock.fifo; unset P`

Must print in the MCP stderr log:
- `live.ready` with `"payer":"JJKA…XEXUA"` and `"usdc":"19950000"`, which must match the E1-6.2 balance;
- `mcp.started` with `"paymentMode":"live","network":"algorand-testnet"`.

**Abort if** you see `LIVE_ACK_*`, `KEYSTORE_PATH_REQUIRED`, `UNLOCK_FIFO_INVALID`, an address mismatch, a network-guard refusal, or exit code 5. A wrong passphrase (`KEYSTORE_DECRYPT_FAILED`) happens before any network access: retry once, and record it.

## E1-6.6 One rental (owner drives the agent) — **LIVE (signs and submits one 0.05 USDC payment; approval required)**

In the MCP client session, ask for the following, one tool call each, and save every tool result verbatim to `~/.payg-signer/e1-6/mcp-run.log`:

1. `list_resources`: `dev-scope-01`, `pricing[0].amount` `"50000"`, `payTo` = `$PROVIDER`, `mode` `"TESTNET"`.
2. `reserve_resource` on `dev-scope-01`, 300 s: `state` `"HELD"`, `amount` `"50000"`. Record the `rentalId`.
3. `activate_rental`: `state` `"ACTIVE"` and a `txId`. Record the `txId`. The MCP log shows `payment.authorized` → `payment.signed` → `payment.state confirmed`.
4. `operate_device` with `measure`: `ok:true`, `sequence` 1.
5. `release_rental`: `state` `"ENDED"`, `endReason` `"released"`.
6. `get_rental`: `payments[0]` has `status` `"confirmed"`, `evidenceSource` `"chain"`, a `confirmedRound` and an `explorerUrl`.
7. `get_payment_evidence`: `customer[0].settlement` **`"testnet"`**, `state` `"confirmed"`, `submissionAttempts` 1, `provider.freshness` `"LIVE"`.

Run steps 6 and 7 **before** stopping the provider. In E1 the re-read after the provider stopped returned `UPSTREAM_UNAVAILABLE`.

**Abort and do not improvise if:**
- `activate_rental` returns pending or unknown, or the log shows `SIGNER_OUTCOME_UNKNOWN`. Do **not** retry signing. Follow procedure §6a: restart the MCP with the same environment, unlock again, and let startup recovery resubmit or look up the same bytes.
- There is a policy denial, or a facilitator verify or settle failure.
- The label is anything other than `testnet` after `confirmed`. Record it, keep everything, and stop.
- A second payment is ever proposed.

## E1-6.7 Stop and capture evidence (owner)

1. Stop the MCP client (the key locks on exit), then terminals A2 and A. Confirm with `ps` that no `rental-mcp`, `rental-server` or `device-sim` process is left.
2. Journal, offline and read-only:
   ```
   PAYG_MCP_HOME=$HOME/.payg-signer/e1-6/mcp-home PAYG_PROVIDER_URL=http://127.0.0.1:8402 npm run -s mcp:journal > "$EV/journal.json"
   ```
   `mcp:journal` never prints signed bytes, keys or tokens. It does not query the chain, so it shows `testnet_pending` at most. That is expected, and the `testnet` label comes from E1-6.6 item 7. Still check the file for `signedTxnB64`; it must not be there.
3. Chain evidence — **LIVE (GET only; covered by the E1-6.2 approval)**. Put the txId, round and group from step 6 into `T`, `R` and `G`. `FV` and `LV` are firstValid and lastValid from `payment-tx.json`.
   ```
   cap payment-tx.json   "https://testnet-idx.algonode.cloud/v2/transactions/$T"
   cap payment-group.json "https://testnet-idx.algonode.cloud/v2/transactions?round=$R&group-id=$(node -p 'encodeURIComponent(process.argv[1])' "$G")"
   cap indexer-txid-search.json "https://testnet-idx.algonode.cloud/v2/transactions?txid=$T&min-round=$FV&max-round=$LV"
   cap balance-after-payer.json    "https://testnet-api.algonode.cloud/v2/accounts/$PAYER/assets/10458941"
   cap balance-after-provider.json "https://testnet-api.algonode.cloud/v2/accounts/$PROVIDER/assets/10458941"
   ```
   Must show:
   - an axfer of ASA 10458941, amount 50000, from `$PAYER` to `$PROVIDER`, with **fee 0** and a `confirmed-round`;
   - in the group, the facilitator fee payer paying the fees;
   - payer balance before − 50000 and provider balance before + 50000.
4. Copy `mcp-run.log`, `provider.log` and `device.log` into `$EV`. Grep all of them, plus `journal.json`, for `passphrase`, `mnemonic`, `sk`, `signedTxnB64` and `PAYMENT-SIGNATURE`. Remove nothing silently: if a hit appears, stop and ask before publishing. Never copy a keystore, `provider.sqlite`, the secrets store or the FIFO.
5. Release evidence:
   - the `release_rental` result (`ENDED`, `released`, `endedAt`);
   - `get_rental` showing `state` `ENDED` with the confirmed payment;
   - provider log lines for the release.

   Release is off-chain, so there is no release transaction.
6. Hand `$EV` to an agent for the evidence PR: README, MANIFEST check, audit entry, and roadmap row 009.2. The agent runs `shasum -a 256` over every file against `MANIFEST.txt` and makes no network call.

## E1-6 pass criteria (all required)

- One signature, one submission. The journal reads `proposed → authorized → signed → submitted → confirmed`.
- The provider shows `evidenceSource: chain` and a confirmed round. The payer's fee is 0 and the fee payer is the facilitator.
- `get_payment_evidence` shows customer label **`testnet`**.
- The rental ends `ENDED` (`released`). The balances move by exactly 0.05 USDC.
- No abort condition was hit, and every deviation is recorded in the audit log.

## Live-action summary

| Step | Live? | What it touches |
|---|---|---|
| E1-6.0, E1-6.1, E1-6.3 | No | Local files, git, npm |
| E1-6.2 | **LIVE, read-only** | GET to facilitator `/supported`, algod params and account assets |
| E1-6.4 | **LIVE** | Provider reads algod and indexer, and later calls the facilitator's verify and settle |
| E1-6.5 | **LIVE** | Keystore unlock; MCP reads algod and indexer |
| E1-6.6 | **LIVE, money movement** | Signs and submits one 0.05 TestNet USDC payment |
| E1-6.7 (3) | **LIVE, read-only** | GET to indexer and algod |
| E1-6.7 (1, 2, 4–6) | No | Local logs and journal; agent evidence PR |
