# Read-only TestNet re-read after the indexer `next-token` fix (PR #46)

Owner-approved on 2026-12-26: a read-only re-read of txid `5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ` (confirmed round 70587431). The original E1-4 evidence is in PR #45.

| File | Code | Indexer observation | Settlement label |
|---|---|---|---|
| `before-fix-origin-main.json` | `origin/main` 65113d1 | `unknown` (the answer carries `next-token`, so it is rejected as partial) | `testnet_pending` |
| `after-fix-pr46.json` | `fix/indexer-txid-next-token` 089b505 | `present` (searched rounds 70587429–70587441) | `testnet` |

Both runs took place on 2026-12-26 around 11:00Z, one right after the other, against the same public endpoint. Each file lists every HTTP call: its timestamp, method (always GET), path, status and the sha256 of the response body. The txid search still returns `next-token` `JxQ1BAAAAAABAAAA` with a single matching result.

## Method (read path only)

In the PR #45 `mcp-reread.log`, the full `rental-mcp` ran in live mode. That process unlocks the keystore at startup (`unlock.fifo`), so it was **not** used here. This re-read runs only the code that produces the customer label:

1. `IndexerChainEvidence` + `HttpIndexerSearchClient` (`apps/rental-mcp/src/payments/live-evidence.ts`, `live/indexer.ts`) observe the txid inside its signed validity window (first-valid 70587429, last-valid 70587441). It makes the same calls as `RentalReader.chainPresent` (`apps/rental-mcp/src/read-tools.ts`).
2. `settlementLabel` (`apps/rental-mcp/src/cli/settlement-label.ts`) is applied to the record fields published in PR #45: state `confirmed`, outcome `CONFIRMED` with provider evidence, and signer `keystore:<payer>`. `chainPresent` is set from that observation, as in `localPayment`.

The script's fetch was pinned to `https://testnet-idx.algonode.cloud`, and it refused anything other than GET. It read no keystore, passphrase, mnemonic, key, `testnet.env`, journal or secrets store. `PAYG_PAYMENT_MODE` was unset. Nothing was signed, submitted, funded or opted in. Command (run from the repo root, once per checkout):

```
env -u PAYG_PAYMENT_MODE node --no-warnings --import tsx reread.mts <checkout-root> "<label>"
```
