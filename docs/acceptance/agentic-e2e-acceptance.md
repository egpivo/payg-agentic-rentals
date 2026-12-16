# Agentic E2E Acceptance

Status: **proposal**. This extends `mvp-acceptance.md` (AC1–AC14 remain). TestNet only.

| # | Criterion | Priority |
|---|---|---|
| E1 | Agent A (Claude Code with the rental MCP plugin) calls `list_resources` and sees `gpu-1` available | P0 |
| E2 | `get_resource` shows exclusive=true, durations, USDC ASA 10458941, payTo | P0 |
| E3 | `reserve_resource` returns a reservation with a binding amount and holdUntil; a repeat with the same idempotencyKey returns `duplicateOf` | P0 |
| E4 | `activate_rental` pays via x402 and returns ACTIVE + a txid; the txid is confirmed on a TestNet explorer (amount, asset, receiver match) | **P0 (hackathon proof)** |
| E5 | `get_rental` returns payment evidence with `verified.chain = true` (independent algod/indexer check) | P0 |
| E6 | Agent B (separate runtime and session account) calls `reserve_resource(gpu-1)` and gets `OCCUPIED`; **B's account balance is unchanged** | P0 |
| E7 | After expiry, B can reserve and activate | P1 |
| E8 | An amount over the per-tx cap gives `POLICY_DENIED` before any reservation or signature (journal shows no signature) | P1 |
| E9 | Replaying A's `PAYMENT-SIGNATURE` causes no second settlement or rental (server and chain) | P1 |
| E10 | Killing the MCP after signing and restarting: the journal shows the unresolved row; `get_rental` reconciles without re-signing | P1 |
| E11 | Same flow works from Codex with the same MCP package | P1 |
| E12 | Recorded demo video ≤ 3 min showing E1–E6 plus explorer links; README lists the txids | P0 |
| E13 | No private keys in the repo; session account mnemonics only in local `.env` (gitignored) | P0 |
| E14 | Agent A `renew_rental` extends `exclusiveUntil` from the current expiry (not from now), with a second txid | P1 (demo headline) |
| E15 | Agent A `release_rental` ends the rental early; Agent B's next `reserve_resource` succeeds | P1 (demo headline) |
