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
