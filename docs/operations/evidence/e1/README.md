# Gate E1 — first TestNet rental evidence (2026-12-26)

Raw, unmodified responses from the approved public endpoints (`MANIFEST.txt` lists URL, UTC time, HTTP status and SHA-256 for each), plus the agent-side transcripts.

| File | What it shows |
|---|---|
| `payment-tx.json` | Payment `5EZLVJU5…7LWQ`: axfer payer → provider, USDC ASA 10458941, 50000 (0.05 USDC), **fee 0**, confirmed round 70587431 |
| `payment-group.json` | Its atomic group: the facilitator fee payer `ZMFK2OI7…` pays 2000 µALGO for both transactions (fee sponsorship verified) |
| `optin-payer-tx.json`, `optin-provider-tx.json` | E1-3 USDC opt-ins (rounds 70586929, 70586947) |
| `balance-after-*.json` | USDC after the rental: payer 19.95, provider 0.05 |
| `indexer-txid-search-next-token.json` | The indexer's answer to the MCP's own `txid` search: it includes `next-token`, which the MCP treats as partial (see Finding) |
| `mcp-rental-run.log` | The real `rental-mcp` (live, TestNet) driven over stdio: reserve → activate → operate → release → evidence |
| `mcp-reread.log` | Read-only re-read about 3 minutes later (provider already stopped) |

Explorer: https://lora.algokit.io/testnet/transaction/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ

The transcripts contain no passphrase, key or signed transaction bytes. TestNet USDC has no monetary value.

## Finding: settlement label stays `testnet_pending`

The customer label requires provider confirmation **and** the MCP's own indexer observation. The payment is provider-confirmed and present on chain, but `HttpIndexerSearchClient.searchTransactions` (`apps/rental-mcp/src/payments/live/indexer.ts`) refuses any answer with a `next-token` as "paginated/partial". Algonode's indexer returns a `next-token` whenever there are results, even for a `txid` query that can match at most one transaction. The observation is therefore `unknown`, and the label never upgrades. The failure is on the safe side (never over-claims). Fixing it touches `payments/` and needs owner approval.
