# PR #9–#12 Remediation Plan

Date: 2026-12-20. Source review: Task 009 (final adversarial review). Owner decisions: PR #9 Option A (provider-side token recovery); PR #10 all opt-in signing through `GuardedSigner`; conditional integration approval, the owner keeps merge authority.

## 1. Baseline (verified before any change)

| PR | Branch | Base | HEAD | Draft | Gate |
|---|---|---|---|---|---|
| #9 | `feat/mcp-lifecycle` | main | `6d1f1de` | yes | A3 → A3-R |
| #10 | `feat/live-adapters` | main | `d55f2d5` | yes | A4 → A4-R |
| #11 | `feat/composite-provider` | main | `e5cd487` | yes | C3 → C3-R |
| #12 | `feat/rentals-of-rentals` | `feat/composite-provider` | `14d6a9b` | yes | C4 → C4-R |

`main` = `bd6ded6`. The HEADs match the Task 009 report, so there is no discrepancy. Integration baseline (clean clone, main + #9–#12): typecheck, lint and build pass; 480/480 tests pass; `npm audit` reports 0; `git diff --check` is clean.

Branch dependency: #12 is stacked on #11. The #11 fixes land on `feat/composite-provider`, then that branch is merged forward into `feat/rentals-of-rentals`. This is a merge, not a rebase, so no history is rewritten.

## 2. Findings in scope

| ID | PR | Sev | Finding | Reproduction |
|---|---|---|---|---|
| A3-P1-1 | #9 | P1 | If the activation response is lost, the retry gets ACTIVE without a token. The MCP tool then returns `ok:true` with `accessToken:"unavailable"`, and there is no re-issue path. | `scratchpad/repro-token-loss.test.ts` (Task 009): sign=1, settle=1, operate fails |
| A4-P2-1 | #10 | P2 | The opt-in calls `signMessage` outside `GuardedSigner`. | `payments/live/optin-run.ts` |
| A4-P2-2 | #10 | P2 | The opt-in has no journal, so a re-run after an unknown outcome re-signs. | same |
| C3-P2-1 | #11 | P2 | The refund submit is not write-ahead. | `composite-provider/src/settlement.ts` |
| C3-P2-2 | #11 | P2 | ACQUIRING has no deadline. | `orchestrator.ts` |
| C3-P2-3 | #11 | P2 | Component renterKeys and tokens are stored in plaintext in the orchestration DB, which has no 0600 permissions. | `store.ts` |
| C3-P2-4 | #11 | P2 | A component 4xx after a signed payment is treated as definitive. | `client.ts` / `orchestrator.ts` |
| C4-P2-1 | #12 | P2 | The inner manifest is not re-bound between discovery and reservation. | `catalog.ts` |
| C4-P2-2 | #12 | P2 | The outer status lags the inner status (access still fails closed). | polling model |

## 3. Interfaces that must stay compatible

- `RentalProtocol` (rental-server), plus the existing HTTP routes and their response schemas. Only additive changes are allowed.
- The `renterKey` authentication model: hash-at-rest and constant-time compare.
- The `PaymentCoordinator` / `GuardedSigner` / journal contracts from PR #4. The authorization linearization point stays unchanged.
- The composition manifest format and limits (depth 2 / 8 / 16), `resaleAllowed` and `manifestId` binding.
- The MCP tool names and argument schemas in `server.ts`. Customers keep using the same tools for primitive and composite rentals.

## 4. Implementation sequence

1. **#9:** inspect token storage. If only the hash is stored, implement rotation: `POST /rentals/:id/token/rotate`, authenticated by renterKey, allowed only for ACTIVE rentals with confirmed payment. It is a single SQLite transaction with a generation counter, so a single valid token is the invariant. Then wire it into `lifecycle.ts`.
2. **#10:** model the opt-in as a payment-journal intent of kind `asset_optin` (amount 0, receiver = sender, ASA 10458941) with a dedicated policy branch. Signing goes through `GuardedSigner` and byte-level validation, and recovery reuses the journal. Delete the direct `signMessage` path.
3. **#11:** classify component outcomes (definitive vs. unknown); add a persisted acquisition deadline that moves to `RECOVERY_REQUIRED`; persist the refund intent before submitting; encrypt or hash component secrets at rest; enforce 0600 on the DB.
4. **#12:** merge #11 forward; re-validate and hash-bind the inner manifest at reservation; re-observe before access; document the polling latency.
5. Integration in a clean clone, 3× full suite with an isolated `TMPDIR`; then the final report.

No live network access, secrets, signing, opt-in execution or merges at any step.
