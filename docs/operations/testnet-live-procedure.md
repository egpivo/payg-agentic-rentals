# TestNet live procedure: one keystore-signed x402 payment

> **STATUS: NOT EXECUTED.** This is a plan only. No step below may be run until the owner gives **explicit written approval at Gate E1** for this exact procedure (date, operator, amount and accounts recorded in the audit log). Approval of Gate A2 (Task 005.5, offline) does **not** approve any live step.

Network: **Algorand TestNet only** (genesis `SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=`, `testnet-v1.0`). MainNet is refused by the keystore, the signing backend and the evidence adapter; do not attempt to work around this.
Asset: TestNet USDC, ASA **10458941**. Amount: one payment ≤ the P9 per-tx cap (0.05 USDC = 50000 base units).

## 0. Preconditions (all required)
1. Gate E1 approval recorded in `logs/development/task-001-audit.md` naming this file and its commit.
2. The Task 005.7 live adapters (`createLiveAdapters`: algod `ChainParamsSource`, HTTP `ProviderTransport`, indexer client, facilitator client, USDC readiness) are reviewed and merged (Gate A4). They are verified offline only.
3. The operator works on their own machine, in a terminal (TTY). No CI, no agent session holds the passphrase.
4. The existing Phase 0 wallet file (`~/.payg-phase0/testnet.env`) is **not** used or read by this procedure.
5. Spending policy: per-tx 50000, session ≤ 200000, allow-list = the provider's recipient and ASA 10458941 only.

## 1. Account creation (operator, offline)
```
mkdir -p ~/.payg-signer && chmod 700 ~/.payg-signer
node --import tsx apps/rental-mcp/src/cli/keystore-create.ts --out ~/.payg-signer/testnet.keystore.json
```
- Enter the passphrase twice at the no-echo prompt (≥ 12 bytes; store it in the operator's password manager, never beside the keystore, never in env vars, shell history or MCP config).
- The CLI prints only `{ "address": "...", "network": "..." }`. Record the address in the audit log.
- Verify: `ls -l` shows `-rw-------`.

## 2. Funding (owner-approved, minimal)
- ALGO: fund the address from the TestNet dispenser with the minimum needed for account MBR + one ASA opt-in (≈ 0.2 ALGO). Payment fees are sponsored by the facilitator (P26), so no further ALGO is required.
- USDC: after step 3, obtain ≤ 0.10 TestNet USDC from the Circle faucet. This is the **maximum exposure** of the run.

## 3. Opt-in to USDC ASA 10458941
- Only with Gate E1 approval recorded. Operator, in a TTY:
```
node --import tsx apps/rental-mcp/src/cli/usdc-optin.ts --i-have-gate-e1-approval \
  --keystore ~/.payg-signer/testnet.keystore.json --confirm-address <ADDR from step 1> \
  --algod <approved TestNet algod https URL> --timeout-ms 10000 \
  --journal-home ~/.payg-signer/optin-journal
```
- The CLI verifies TestNet genesis (MainNet refused), checks readiness (funded, not already opted in), and drives an `asset_optin` intent through the payment coordinator: policy → journal → GuardedSigner (keystore backend; key locked right after) → signed bytes journaled → one POST → pending lookup. It never re-signs. An `unknown` outcome prints the txId; **re-running the same command** recovers the journaled attempt by resubmitting / looking up the same bytes. An unresolved signing claim requires owner resolution.
- Then confirm readiness (`UsdcAccountReadiness`: opted in, USDC ≥ amount) before step 5.
- Evidence: opt-in txId and confirmed round.

## 4. Unlock
- Start the MCP server/operator process in a TTY; it prompts for the passphrase (or reads it from an operator-opened fd, e.g. `3<` a file on an encrypted volume that is deleted afterwards).
- Confirm the logged signer id is `keystore:<address>` and the address matches step 1.

## 5. One payment
- Reserve one rental at the provider, then pay once via `PaymentCoordinator.pay` (TestNet, ≤ 50000 base units).
- Expected: `authorized → signed (journaled) → submitted → confirmed`.
- If the outcome is `unknown`: **do not retry signing**. Recovery resubmits the same bytes (`recoverAll`). Owner resolution follows §6a.2 of `payment-authorization.md`.
- Lock the key (stop the process) immediately afterwards.

## 6. Evidence capture
- txId, group id, firstValid/lastValid, confirmed round, fee payer address, axfer fee 0 (from the indexer, by txId and round range).
- Provider `PAYMENT-RESPONSE` and its settlement record.
- Journal excerpt (`payments.json` record; **redact `signedTxnB64` and the group bytes**).
- Balances before/after (USDC −amount; ALGO unchanged except opt-in).
- Append all to the audit log; never include the keystore file, passphrase or key.

## 7. Abort conditions
Abort and record if any of: genesis or network mismatch; address mismatch; policy denial; any `SIGNER_OUTCOME_UNKNOWN`; facilitator verify failure; exposure would exceed 0.10 USDC.
