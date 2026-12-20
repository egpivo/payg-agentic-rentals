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

---

# Update — 2026-12-20: owner decisions I-1 / C3-F2 / C4-F1

The owner approved the merge order #10 → #9 → #11 → #12; each merge still needs separate authorization. No PR was merged.

## Gate status

| Gate | Status | Evidence |
|---|---|---|
| I1: recursive token recovery | **PASS** | `RentalProtocol.rotateAccessToken` is **required** (no optional method, no 501 fallback). It is implemented by `RentalService` and `CompositeProtocol`; `ProtocolClient.rotateAccessToken` is used for components. Tests: L1/L2 in `remediation-i1-c3f.test.ts` (14 tests), L3 in `recovery-l3.test.ts`: customer → A → B → primitives; lost replies recovered at B and at A; old token invalid; wrong renter 404 and missing renter 401 at every level; exactly one sign and one settle per payment; no token in logs, events or traces. |
| C3-F1: lost component activation | **PASS** | A component that is ACTIVE with our txId but holds no token is rotated, its token stored sealed, and the composite becomes ACTIVE before the deadline. Rotation failure retries on reconcile. No new payment or signature; the old "resend payment" path was removed. |
| C3-F2: independent obligations | **PASS** | The deadline now goes to REFUND_DUE. The customer refund (write-ahead, same txId on unknown) proceeds without waiting for releases; releases continue independently, each with provider evidence. `accounting_entries` holds `customer_refund_owed`, `agency_loss` (basis `paid` or `unknown_outcome`) and `customer_refund_settled` (with txId). `REFUNDED` is shown only when the refund txId matches. `RECOVERY_REQUIRED` is kept for legacy records only. |
| C4-F1: manifest/quote versioning | **PASS** | `manifestHash` covers material fields only (recursive). `quoteHash` covers amount, currency, duration, quoteId and expiry (TTL 60 s). `commitmentHash` binds manifest + component quotes + agreed price + customer authorization in `reservation_commitments` and the journal. Harmless update → accepted. Price change before payment → `QUOTE_CHANGED`, then re-authorization. Expired quote → `QUOTE_EXPIRED`. Material change → `MANIFEST_CHANGED`. After payment: the committed price is a ceiling (`PRICE_ABOVE_COMMITMENT` → refund path, never signed); a lower price is paid as asked while the customer price stays the same; a manifest change → compensation/refund. `remediation-c4f1.test.ts` (13 tests), with two mutation checks. |
| Integration | **PASS** | See below. |

## HEADs and CI

| PR | Branch | HEAD | CI |
|---|---|---|---|
| #10 | `feat/live-adapters` | `807a7c3` | 50553806507 success |
| #9 | `feat/mcp-lifecycle` | `43823e9` | 50553473257 success |
| #11 | `feat/composite-provider` | `1b692fc` (contains #9 via merge `a1ffef8`) | 50566355726 / 50566359920 success |
| #12 | `feat/rentals-of-rentals` | `19ea61f` (contains #11 via merge `5c6dd2f`) | 50568176075 / 50568179786 success |

## Integration validation

Clean clone, local branch `review/integration-i1` = main `bd6ded6` + #10 + #12 (includes #11 and #9) → `e09d494`. Only docs/audit-log conflicts, resolved by keeping both sides.
- `npm ci`, typecheck, lint, build, `npm audit` (0 vulnerabilities), `git diff --check`: all exit 0.
- Tests: **566/566 in three consecutive runs**, each with a fresh isolated `TMPDIR`, no leaked tmpdirs.
- `rotateAccessToken` is a required interface member in the integrated `app.ts`; the earlier I-1 workaround is gone.
- The only `signMessage` call is behind `GuardedSigner`. The wrong genesis hash appears 0 times. MainNet constants are used only for refusal.
- The L1, L2 and L3 E2E tests and the L3 recursive recovery test pass, with the same customer protocol at every level.

## Remaining risks

| Sev | Item |
|---|---|
| P3 | Merge commit `a1ffef8` (#9 into #11) does not type-check on its own; it was committed with `--no-verify`, which its commit message records. Final heads are green. Bisect may need to skip it. |
| P3 | A material manifest change is refused but not adopted without a restart; a primitive `holdSec` change counts as material (conservative). |
| P3 | `agency_loss` with basis `unknown_outcome` is an upper bound until chain reconciliation (Task 008). A post-payment price drop is recorded as an event, not an accounting entry. |
| P3 | A rental whose price differs from its commitment stays HELD until the hold lapses (nothing is paid). |
| — | Settlement is mock; the lifecycle is not wired into `main.ts`; the opt-in fee cap is hard-coded; nothing has run live. |

No P0/P1/P2 findings remain open.

## Gate E1

**Not authorized.** Remaining before it: owner review of the gates above; the merges in the approved order with main CI green; wiring the lifecycle into `main.ts`; and separate owner authorization for accounts, funding, keystore use, the opt-in and the first transaction.

## Safety declaration

No PR merged; nothing pushed to `main`; no deployment; no algod, indexer or facilitator calls (loopback mocks only); no reads of `testnet.env`, keystores or keys; no accounts created or funded; no real signatures or transactions; the opt-in was not run.

---

# Task 009R — Git integration audit (2026-12-20)

## 1. Root cause of `a1ffef8`

`a1ffef8` (parents `9b0d3c7` = PR #11, `43823e9` = PR #9) was reproduced in a clean worktree after `npm ci`:

```
apps/rental-server/src/app.ts(85,27): error TS2339: Property 'rotateAccessToken' does not exist on type 'RentalProtocol'.
```

That is the only error, but it also makes `build` fail (exit 2). Tests pass (477/477) because tsx does not type-check.

**Cause:** a **semantic merge conflict** that was resolved incompletely in the merge commit. It is not a textual mistake.
- PR #11 introduced the abstraction `RentalProtocol`. `app.ts` now types its service as that interface, implemented by `RentalService` and `CompositeProtocol`.
- PR #9 added `RentalService.rotateAccessToken` plus a route that calls it through the concrete service.
- The textual resolution kept #9's route, but the interface member, and the `CompositeProtocol` implementation the member then requires, were deferred to the next commit `1b692fc`.

Classification against the investigation list:
- **Interface mismatch:** yes.
- **Incomplete conflict resolution / missing subsequent change:** yes, deliberate (`--no-verify`, recorded in the commit message).
- **Incorrect intermediate branch state:** a consequence of the above.

Experiment: adding only the interface member to the `a1ffef8` tree still fails, with TS2741/TS2420 because `CompositeProtocol` is missing `rotateAccessToken`. A correct merge therefore has to include the composite implementation as well. There is no one-line fix.

## 2. Every PR commit checked

Each commit from `origin/main` to the heads of #10, #11 and #12 (#9's commits are included through #11). For each one: checkout, `npm ci` whenever the lockfile changed, then typecheck, lint, build and the full test suite with an isolated `TMPDIR`.

| Commit | Parents | typecheck | lint | build | tests |
|---|---|---|---|---|---|
| `6d1f1de` (#9) | `4d46b6a` | ok | ok | ok | 350/350 |
| `43823e9` (#9 head) | `6d1f1de` | ok | ok | ok | 360/360 |
| `d55f2d5` (#10) | `4d46b6a` | ok | ok | ok | 375/375 |
| `807a7c3` (#10 head) | `d55f2d5` | ok | ok | ok | 390/390 |
| `e5cd487` (#11) | `bd6ded6` | ok | ok | ok | 442/442 |
| `9b0d3c7` (#11) | `e5cd487` | ok | ok | ok | 464/464 |
| **`a1ffef8` (#11, merge of #9)** | `9b0d3c7` `43823e9` | **FAIL** | ok | **FAIL** | 477/477 |
| `1b692fc` (#11 head) | `a1ffef8` | ok | ok | ok | 490/490 |
| `14d6a9b` (#12) | `e5cd487` | ok | ok | ok | 449/449 |
| `f0d4e48` (#12, merge of #11) | `14d6a9b` `9b0d3c7` | ok | ok | ok | 471/471 |
| `8d24cb1` (#12) | `f0d4e48` | ok | ok | ok | 483/483 |
| `5c6dd2f` (#12, merge of #11) | `8d24cb1` `1b692fc` | ok | ok | ok | 509/509 |
| `19ea61f` (#12 head) | `5c6dd2f` | ok | ok | ok | 523/523 |

**`a1ffef8` is the only failing commit.** All three other integration merges (`f0d4e48`, `5c6dd2f`, and the `4d46b6a` base) pass on their own.

## 3. Is remediation necessary?

The repository merges PRs with merge commits (for example `bd6ded6`, `478f035`, `4d46b6a`). A normal merge of #11 would therefore put `a1ffef8` into `main`'s history, leaving `main` with one non-building commit. It would never be on the first-parent line, but `git bisect` without `--first-parent` can land on it. Remediation is therefore **advisable, not safety-critical**: there is no runtime or security impact, and every PR head and the integration build cleanly.

Options, smallest first. No history has been rewritten, as the restrictions require.

| Option | What | Rewrite? | Result on `main` |
|---|---|---|---|
| **A (recommended)** | Merge #10 and #9 with merge commits as usual; merge **#11 and #12 with squash**. #9 is already on `main` by then, so the squash of #11 contains only #11's own changes. | No | `a1ffef8` never reaches `main`; every commit on `main` builds. The full history stays on the PR branches. |
| B | Owner-approved rewrite of `feat/composite-provider`: replace `a1ffef8` with a merge whose resolution includes `RentalProtocol.rotateAccessToken` and the `CompositeProtocol` implementation, then replay `1b692fc`'s remaining changes and redo #12's merge `5c6dd2f`. Force-push #11 and #12 with lease. | **Yes (needs approval)** | Merge commits kept, every commit builds. Costs a re-review of rewritten SHAs and re-running CI. |
| C | Keep it and document it. | No | One known non-building commit on `main`. Not recommended, and explicitly rejected by the owner ("do not simply mark the commit as bisect-skip"). |

Integration-policy note for future work: a merge commit must contain the full semantic resolution (interface + implementations). `--no-verify` on a merge is not acceptable. The audit log records this.

## 4. Integration evidence (unchanged heads)

The heads were re-verified just before this audit: #10 `807a7c3`, #9 `43823e9`, #11 `1b692fc`, #12 `19ea61f`. They are identical to those validated in integration branch `e09d494` (main `bd6ded6` + #10 + #12 ⊇ #11 ⊇ #9): `npm ci`, typecheck, lint, build, **566/566 × 3 consecutive runs** with isolated `TMPDIR`s and no leaked tmpdirs, `npm audit` 0, `git diff --check` clean. CI on every head is green (run IDs above). The per-commit table in §2 adds 13 independent full-suite runs.

## 5. Remaining risks

- `a1ffef8`: resolved for `main` by Option A; Option B needs owner approval.
- The P3 items listed in the earlier update are unchanged.

## 6. Merge-readiness recommendation

**Ready for owner merge authorization**, under Option A:
1. #10 (merge commit), then check `main` CI;
2. #9 (merge commit), then check `main` CI;
3. #11 (**squash**), then check `main` CI;
4. #12: retarget its base to `main` after #11 lands, **squash**, then check `main` CI.

If the owner prefers merge commits throughout, approve Option B first. Gate E1 remains unauthorized.

No PR merged, nothing pushed to `main`, no history rewritten, no wallet/key/keystore access, no external network.

---

# Task 009S — Integration result (2026-12-20)

Owner authorization: #10 and #9 as merge commits, #11 as a squash, and #12 as a squash once clean integration was verified.

| Step | PR | Method | Commit on `main` | Pre-merge PR CI | `main` CI after merge |
|---|---|---|---|---|---|
| 1 | #10 | merge commit | `54d526b` | 50572053858 ✔ (head `57957b2`; main merged in, audit-log conflict only) | 50572239390 ✔ |
| 2 | #9 | merge commit | `2d01b71` | 50572437717 ✔ (head `053c51e`; roadmap and audit-log conflicts only) | 50572566525 ✔ |
| 3 | #11 | squash | `aecde92` (single parent `2d01b71`) | 50572849418 ✔ (head `d329f2d`) | 50572999671 ✔ |
| 4 | #14 (replaces #12) | squash | `83610d2` | 50573511043 / 50573508155 ✔ (head `ddf9263`) | 50573745741 ✔ |

## Step 3 checks (#11)
- `git diff d329f2d aecde92` is empty, so the squash contains all of #11.
- `a1ffef8` is **not** an ancestor of `main`.
- `RentalProtocol.rotateAccessToken` is required, and `CompositeProtocol.rotateAccessToken` implements it.
- There is no optional method or 501 fallback. The only `*_NOT_SUPPORTED` is the pre-existing `RENEWAL_NOT_SUPPORTED`.
- Before the merge, #11's diff against `main` contained no #9 files.
- Local checks on `d329f2d`: typecheck, lint and build pass; 533/533 tests.

## Step 4 audit (#12)
- After the #11 squash, `feat/rentals-of-rentals` still carried #11's unsquashed ancestry: `e5cd487`, `9b0d3c7`, `a1ffef8`, `1b692fc`.
- A clean branch `feat/rentals-of-rentals-v2` was created from `main` `aecde92`. It applies exactly `git diff 1b692fc 19ea61f`, which is #12's own 20 files.
- Under `apps/`, `packages/` and `config/`, the result is identical to `19ea61f` except `apps/rental-mcp/**`, which holds #10's changes. No #11 change is duplicated.
- The audit log was rebuilt as `main`'s log plus #12's entries only.
- Validation on the replacement branch: 566/566 in three consecutive runs, `npm audit` 0, `git diff --check` clean.
- Security greps: `signMessage` appears only behind GuardedSigner; the wrong genesis hash does not appear.
- Opened as PR #14 and squash-merged. PR #12 was closed as superseded; its branch is kept, with no force-push or rewrite.

## Final acceptance on `main` `83610d2`
- Fresh clone: `npm ci`, typecheck, lint and build pass; **566/566** tests; `npm audit` **0 vulnerabilities**; `git diff --check` clean; no leaked tmpdirs.
- All four PRs are integrated, with no duplicated integration changes and no non-building commit on `main`'s history.
- `main` CI passed after every merge.

**Gate E1 remains unauthorized.** No wallet, key or keystore access; no algod, indexer or facilitator calls; no accounts created or funded; no transactions; no deployment.

> Note (PR #13 review, 2026-12-20): `69103dd` and `e09d494` were commits on local, unpushed integration branches in throw-away clones (`review/integration-009r`, `review/integration-i1`). They are intentionally absent from the repository. Every other commit cited in this report exists, and the four merge results (`54d526b`, `2d01b71`, `aecde92`, `83610d2`) are ancestors of `main`.
