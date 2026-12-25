# TestNet live procedure: one keystore-signed rental on Algorand TestNet

> **STATUS: NOT EXECUTED.** This is a plan only. No step below may be run until the owner gives **explicit written approval at Gate E1** for this exact procedure (date, operator, amounts and accounts recorded in the audit log). Merging the Task 014A code (Phase A, offline-tested) does **not** approve any live step.

Network: **Algorand TestNet only** (genesis `SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=`, `testnet-v1.0`). MainNet is refused by the configuration, the keystore, the signing backend, the chain-params source, the indexer client and the provider chain client; do not attempt to work around this.
Asset: TestNet USDC, ASA **10458941** (no monetary value). Amount: one rental payment ≤ 0.05 USDC (50000 base units).
Scope: **one primitive provider** (`apps/rental-server`), one rental: reserve → pay → chain-confirmed ACTIVE → one operation → release. Composite providers stay MOCK (Task 008 not implemented) and refuse live settlement.

## Gate E1 code lock

Live mode starts only when the operator sets the ack of **this document's revision**:

- MCP: `PAYG_PAYMENT_MODE=live` and `PAYG_LIVE_ACK=<GATE_E1_ACK>`
- provider: `PROVIDER_LIVE_SETTLEMENT=testnet` and `PROVIDER_LIVE_ACK=<GATE_E1_ACK>`

`GATE_E1_ACK` is `packages/rental-domain/src/gate-e1.ts`; it is derived from the SHA-256 of this file and a test pins the two together, so any edit of this procedure changes the ack. The ack is a deliberate-act marker, not a secret.

## 0. Preconditions (all required)

1. Gate E1 approval recorded in `logs/development/task-001-audit.md`, naming this file, its SHA-256 and the commit.
2. **E1-pre (separately approved, read-only):** one `GET https://facilitator.goplausible.xyz/supported`. Proceed only if it lists `exact` on `algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe` with an `extra.feePayer`. Record the answer. (Fee sponsorship was verified on 2026-12-17 only; it is a facilitator policy and can change.)
3. The operator works on their own machine. No CI and no agent session ever holds a passphrase.
4. The Phase 0 wallet file (`~/.payg-phase0/testnet.env`) is **not** used or read.
5. Approved public TestNet endpoints are named in the audit log: one algod https URL, one indexer https URL, the facilitator URL. Nothing else is configured.

## 1. Accounts (operator, offline)

Two **new** accounts, each in its own keystore:

```
mkdir -p ~/.payg-signer && chmod 700 ~/.payg-signer
node --import tsx apps/rental-mcp/src/cli/keystore-create.ts --out ~/.payg-signer/payer.keystore.json
node --import tsx apps/rental-mcp/src/cli/keystore-create.ts --out ~/.payg-signer/provider.keystore.json
```

- Passphrase at the no-echo prompt (≥ 12 bytes), stored in the operator's password manager, never beside the keystore, never in env vars, shell history or MCP config.
- Each CLI prints only `{ "address": "...", "network": "..." }`. Record both addresses.
- The provider keystore is used only for its USDC opt-in. The provider never signs payments: it receives USDC.

## 2. Funding (owner-approved, minimal)

- ALGO: ≤ 0.2 ALGO to each address from the TestNet dispenser (account MBR + one ASA opt-in). Rental payment fees are sponsored by the facilitator (P26).
- USDC: after step 3, ≤ 0.10 TestNet USDC to the **payer** from the Circle faucet. This is the maximum exposure of the run.

## 3. Opt in both accounts to USDC ASA 10458941

For each keystore, in a TTY:

```
node --import tsx apps/rental-mcp/src/cli/usdc-optin.ts --i-have-gate-e1-approval \
  --keystore ~/.payg-signer/<payer|provider>.keystore.json --confirm-address <ADDR> \
  --algod <approved algod URL> --timeout-ms 10000 \
  --journal-home ~/.payg-signer/optin-journal-<payer|provider>
```

The CLI verifies the TestNet genesis, checks readiness and drives an `asset_optin` intent through the payment coordinator (policy → journal → GuardedSigner → keystore backend). An `unknown` outcome prints the txId; re-running the same command recovers the journaled attempt with the same bytes. Evidence: opt-in txIds and confirmed rounds.

## 4. Start the provider (terminal A)

```
PROVIDER_ADDRESS=<provider ADDR> INTROSPECT_SECRET=<≥16 random chars> DB_PATH=~/.payg-signer/provider.sqlite \
PROVIDER_LIVE_SETTLEMENT=testnet PROVIDER_LIVE_ACK=<GATE_E1_ACK> \
FACILITATOR_URL=<approved facilitator> ALGOD_URL=<approved algod> INDEXER_URL=<approved indexer> \
node --import tsx apps/rental-server/src/main.ts
```

- Binds 127.0.0.1 only. Exits 5 if the chain identity is not TestNet. Expect `chain.identity_verified`, then `server.start` with `"settlement":"testnet"`.
- Start the device simulator for that provider on 127.0.0.1 as in `docs/development/local-runtime.md`.

## 5. Policy and MCP (terminal B)

- `policy.json` (0600) in the MCP home: `maxPerTx` 50000, `maxPerSession` 200000, `maxPerDay` 200000, `allowedProviders` = the provider URL, `allowedRecipients` = the provider address, `allowedAssets`/`allowedNetworks` = TestNet USDC only, no `assetOptIn`.
- Passphrase channel: `mkfifo -m 600 ~/.payg-signer/unlock.fifo`.
- MCP environment (in the client's MCP server config; **no passphrase or key in it**):

```
PAYG_PAYMENT_MODE=live PAYG_LIVE_ACK=<GATE_E1_ACK> PAYG_MCP_CAPABILITY=reserve
PAYG_PROVIDER_URL=http://127.0.0.1:<provider port> PAYG_DEVICE_URL=http://127.0.0.1:<device port>
PAYG_MCP_HOME=<home> PAYG_ALGOD_URL=<approved algod> PAYG_INDEXER_URL=<approved indexer>
PAYG_KEYSTORE=/Users/<you>/.payg-signer/payer.keystore.json PAYG_PAYER_ADDRESS=<payer ADDR>
PAYG_UNLOCK_FIFO=<absolute path of unlock.fifo>
```

- `PAYG_KEYSTORE` and `PAYG_UNLOCK_FIFO` must be full absolute paths. MCP clients do not expand `~` in their config, and a relative path is refused (`KEYSTORE_PATH_REQUIRED` / `UNLOCK_FIFO_INVALID`) before any unlock or network access.
- When the client starts the MCP, it blocks on the FIFO. In terminal C: `read -rs P && printf '%s\n' "$P" > ~/.payg-signer/unlock.fifo; unset P`.
- The MCP refuses to serve unless: the ack matches, the network guard allows only loopback + the algod and indexer hosts, the keystore address equals `PAYG_PAYER_ADDRESS`, algod is TestNet, and the payer is opted in to USDC (exit 5 otherwise). Expect `live.ready` and `mcp.started` with `"network":"algorand-testnet"`.

## 6. One rental

Through the agent: discover → `reserve_resource` (a resource priced ≤ 50000) → `activate_rental` → one `operate_device` → `release_rental` → `get_payment_evidence`.

- Expected journal: `authorized → signed (journaled) → submitted → confirmed`; provider: verify → claim (SETTLING) → settle → **chain lookup matches** → ACTIVE.
- Expected evidence: customer settlement label **`testnet`** (provider-confirmed AND the MCP found the txId on the indexer), provider `evidenceSource: chain`, a confirmed round and a Lora TestNet explorer link.
- Stop the MCP (the key is locked on exit) and the provider immediately afterwards.

## 6a. Recovery (no improvisation)

- `activate_rental` answers pending/unknown: **do not retry signing.** Restart the MCP (same env, unlock again). Startup recovery resubmits or looks up the **same bytes** by txId. The provider reconciler resolves its side by txId.
- A signing claim left by a crash (`authorized` with a claim, `outcome_unknown`): the keystore backend's audit is in-process only, so after a restart it answers "unknown" and the claim needs **owner resolution** (`payment-authorization.md` §6a.2). Use `void_expired` only after `lastValid` has passed and the indexer confirms absence; never re-sign before that.
- Provider fails after payment: the provider records a refund **obligation**; no refund is sent in this slice. Record it.

## 7. Evidence capture

- txId, group id, firstValid/lastValid, confirmed round, fee payer address, axfer fee 0 (indexer, by txId and round range), explorer link.
- Provider settlement record (`evidence_source = chain`) and `PAYMENT-RESPONSE`.
- Journal excerpt (`mcp:journal`; **redact `signedTxnB64` and the group bytes**).
- Balances before/after (payer USDC −amount, provider USDC +amount).
- Append all to the audit log; never include a keystore file, passphrase or key.

## 8. Abort conditions

Abort and record if any of: genesis or network mismatch; address mismatch; ack refused; policy denial; any `SIGNER_OUTCOME_UNKNOWN`; facilitator verify failure; settlement label not `testnet` after confirmation; exposure would exceed 0.10 USDC.
