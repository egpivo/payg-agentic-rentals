# PR #9–#12 Remediation Report

Date: 2026-12-20. Plan: `docs/audits/pr-9-12-remediation-plan.md`. No PR was merged and no live operation was performed.

## Status

| Area | Status |
|---|---|
| PR #9 Token Recovery | **PASS** |
| PR #10 GuardedSigner opt-in | **PASS** |
| PR #11 Composite P2 | **PASS** (one P2 follow-up, listed below) |
| PR #12 Nested consistency | **PASS** |
| Full integration tests | **PASS** (539/539 ×3) |
| Security review | **FINDINGS** (one integration defect, I-1; no P0/P1 open) |
| TestNet readiness | **NOT READY** (Gate E1 needs I-1 resolved, the merges, and owner authorization) |

## PR HEADs and CI

| PR | Branch | HEAD | CI | Gate |
|---|---|---|---|---|
| #9 | `feat/mcp-lifecycle` | `43823e9` | 50553473257 success | A3-R PASS |
| #10 | `feat/live-adapters` | `807a7c3` | 50553806507 success | A4-R PASS |
| #11 | `feat/composite-provider` | `9b0d3c7` | 50554121427 / 50554125443 success | C3-R PASS |
| #12 | `feat/rentals-of-rentals` | `8d24cb1` (merges `9b0d3c7`) | 50555354151 / 50555358767 success | C4-R PASS |

All four PRs are OPEN and Draft. No history was rewritten; #11 was merged forward into #12.

## Before / after

| ID | Before | After | Evidence |
|---|---|---|---|
| A3-P1-1 | Lost activation response led to `ok:true` with `accessToken:"unavailable"`; the customer had paid but could not operate. | `POST /rentals/{id}/access-token/rotate`: renterKey auth (401/404 with no existence leak), requires ACTIVE + confirmed payment, one IMMEDIATE transaction replaces the hash, exactly one valid token. The MCP rotates automatically and `TOKEN_RECOVERY_FAILED` is retryable. No payment side effects. | `token-rotation.test.ts` (7), `lifecycle.test.ts` (+3): signs = 1, settles = 1, 8 concurrent rotations leave 1 valid token, no token in logs |
| A3-P2 | Release hid a pending payment. | Provider returns `PAYMENT_IN_PROGRESS`; MCP returns `PAYMENT_PENDING`. | same |
| A4-P2-1/2 | Opt-in called `signMessage` directly; no journal; re-sign after unknown. | `asset_optin` intent purpose, opt-in-only policy, byte validator (axfer, TestNet, sender = receiver, ASA 10458941, amount 0, no close/clawback/rekey, fee cap, lease = intent hash, validity ⊆ expiry), executed through `GuardedSigner` and the journal; recovery resubmits the same bytes. `signMessage` remains only behind `GuardedSigner`. | `optin-guarded.test.ts` (15) + loopback mock-algod run |
| C3-P2-4 | Component 4xx after signing treated as definitive. | Only a typed 4xx before signing is definitive; otherwise unknown: no re-sign, obligations kept, reconcile by the original txId, access denied. | `remediation-c3.test.ts` (400/401/403/404/409/500, lost response, restart, reconcile) |
| C3-P2-2 | ACQUIRING had no deadline. | Persisted `acquire_deadline` (default 120 s) → `RECOVERY_REQUIRED` (or REFUND_DUE) with refund and release obligations; never activates. | FakeClock + restart tests |
| C3-P2-1 | Refund submit not write-ahead. | `refund_intents`: prepare → persist → send; a crash resends the same txId. | fault-point tests |
| C3-P2-3 | Plaintext component secrets; no 0600. | AES-256-GCM bound to row/column, 0600 key file, DB/WAL/SHM/key refused if group/other bits are set; legacy rows encrypted on open. | mode and tamper tests |
| C4-P2-1 | Inner manifest not re-bound. | `bound_ref_hash` / `bound_manifest_id`; re-validated before reserve, before paying an inner composite, and before access/forward/reconcile; `MANIFEST_CHANGED`; normalized cycle identity. | `remediation-c4.test.ts` (9); a mutation check shows the tests catch regressions |
| C4-P2-2 | Outer status lagged the inner. | Reconcile re-observes ACTIVE composites; inconsistent or unknown inner fails closed; inner loss → outer REFUND_DUE and token revoked; an inner REFUNDED never completes the outer refund. Polling latency is about 2 × reconcile interval at depth two (documented). | same |

## Integration validation

Clean clone, branch `review/integration-009r` (local only, not pushed): main `bd6ded6` + #12 (includes #11) + #9 + #10 → `69103dd`.
- `npm ci`, typecheck, lint, build: exit 0.
- Tests: **539/539**, three consecutive runs, each with a fresh isolated `TMPDIR`, no leaked tmpdirs.
- `npm audit`: 0 vulnerabilities. `git diff --check`: clean.
- Static checks:
  - The wrong genesis hash `…CDe1J4hfqaZv6I=` is absent.
  - The only `signMessage` call is `keystore-backend.ts`, behind `GuardedSigner`.
  - Every MainNet constant is used only for refusal.
  - No secret is placed in argv.
- The Level 1/2/3 mock E2E tests pass (Level 3: customer → composite A → composite B → providers, same customer tools).

## Open findings

| ID | Sev | Finding | Why still open |
|---|---|---|---|
| **I-1** | **P1 (integration)** | #9 adds `rotateAccessToken` to `RentalService`, and #11 introduces the `RentalProtocol` interface without it. The textual merge conflicts in `app.ts`, and a naive resolution fails typecheck. The Composite Provider also does not implement rotation, so **a customer of a composite rental still has the original A3-P1-1 problem**. | The integration branch makes the method optional (returning 501 NOT_SUPPORTED) only so the suite can run. The real fix spans #9 and #11 and needs a merge-order decision. |
| C3-F1 | P2 | A lost component activation reply leaves the composite unable to get the component token (the payment is proven). It goes to the deadline and then a refund. | Needs the composite client to call the #9 rotate API; depends on #9 being merged. |
| C3-F2 | P3 | The customer refund waits in RECOVERY_REQUIRED until every component release has evidence. | Conservative by design; owner preference. |
| C4-F1 | P3 | Any inner manifest/quote hash change (including a benign price change) refuses or refunds; there is no automatic re-discovery. | Fail-closed by design. |
| A4-F1 | P3 | The opt-in fee cap is hard-coded (2000 µALGO); the restart test is in-process only; an opt-in that is unknown past lastValid stays unknown until the owner resolves it. | Conservative; follow-up. |
| — | — | Settlement is mock only; the lifecycle is not wired into `main.ts`; nothing has run live. | Gate E1 scope. |

## Merge recommendation (owner decides)

Recommended order, changed from the plan because of I-1:
1. **#10**: independent, ready.
2. **#9**: ready on its own.
3. **#11, then #12**: after an I-1 fix commit on `feat/composite-provider`, rebased only by merge from main once #9 has landed. The commit adds `rotateAccessToken` to `RentalProtocol`, implements it in the Composite Provider (rotating the customer token under the same rules), and wires the C3-F1 component-token recovery. Then merge #11 forward into #12 again.

## Gate E1

**Not ready and not approved.** Remaining: I-1 fixed; the merges above; main CI green; the lifecycle wired into `main.ts`; owner authorization for account creation and funding, keystore use, the opt-in, and the first transaction. Passing mock tests is not TestNet readiness.

## Owner decisions

1. Approve the I-1 approach and the revised merge order (#10 → #9 → I-1 fix on #11 → #11 → #12).
2. C3-F2: keep refunds gated on component-release evidence, or allow an earlier customer refund.
3. C4-F1: accept fail-closed on any inner manifest/quote change for the MVP.

## Safety declaration

No PR merged, nothing pushed to `main`. No deployment. No algod, indexer, facilitator or other external API calls (loopback mocks only). No reads of `testnet.env`, keystores or private keys. No accounts created or funded. No real signatures or transactions; the opt-in was not run. No security invariant was weakened; two #11 test expectations that asserted the defect were corrected.
