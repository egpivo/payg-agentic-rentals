# Implementation Roadmap — Composable Rental Protocol

The central tracker. It is updated by every task PR. Implementation status and verification status are **separate** columns: a Draft PR with green CI is neither merged nor live-verified.

**Statuses:**
- implementation: `NOT_STARTED` · `DESIGN_READY` · `IN_PROGRESS` · `BLOCKED` · `READY_FOR_REVIEW` · `APPROVED` · `MERGED`;
- verification: `—` · `VERIFIED_MOCK` · `VERIFIED_TESTNET`.

**Deadline:** 2026-12-31 18:29 UTC per the DoraHacks countdown [V `docs/research/hackathon-requirements.md`]; **target submission 2026-12-30**. Progress is measured by gates and working capabilities, not test counts.

Last updated: 2026-12-19 (Gate A1 closed, PR #4 merged; Gate B1 approved).

## Dependency graph
```mermaid
flowchart LR
  A1[005.4.1 payment closeout] -->|Gate A1| A2[005.5 TestNet signer + provider adapter]
  A2 -->|Gate A2| A3[005.6 primitive MCP lifecycle]
  A3 -->|Gate A3: fallback demo| E1
  B1[006.1 spec revision] -->|Gate B1| C1[007.1 composition domain]
  B1 --> C2[007.2 provider configuration]
  C1 -->|Gate C1| C3[007.3 Composite Provider]
  C2 -->|Gate C2| C3
  C3 -->|Gate C3| C4[007.4 depth two]
  C3 --> D1[008.1 shared financial authority]
  A1 --> D1
  D1 -->|Gate D1| D2[008.2 back-to-back settlement]
  A2 -.real signer, not needed for mock.-> D2
  D2 -->|Gate D2| D3[008.3 failure + recovery acceptance]
  C4 -->|Gate C4| D3
  D3 -->|Gate D3| E1[009.1 TestNet readiness]
  E1 -->|Gate E1 owner approval| E2[009.2 live TestNet acceptance]
  E2 -->|Gate E2| E3[009.3 demo + submission]
```
Tracks A (payment) and C (composition, mock settlement) run in parallel; they meet at 008.1 (needs the approved payment core) and at 009.x (needs the live signer).

## Tasks
| Task | Objective | Depends on | Impl. status | Verification | Branch / PR | Commit | Gate / acceptance | Blockers | Owner decision | Next |
|---|---|---|---|---|---|---|---|---|---|---|
| 001–003.2 | Research, domain, product decisions | — | MERGED (docs) | — | main | — | — | — | — | — |
| Phase 0 | x402 USDC on TestNet feasibility | — | done (spike, outside repo) | VERIFIED_TESTNET (2 transfers) | — | — | — | — | — | — |
| 004 / Phase 1 | Primitive rental server, settlement, reconciliation | — | MERGED | VERIFIED_MOCK | PR #1 | `bbc230b` | — | — | — | — |
| 005.1 | Client renterKey | 004 | MERGED | VERIFIED_MOCK | PR #2 | `4b5d31e` | — | — | — | — |
| 005.2–005.2.2 | stdio MCP, read + reserve, secrets store | 005.1 | MERGED | VERIFIED_MOCK | PR #3 | `5f39d4f` (squash) | — | — | — | — |
| 005.3–005.4 | Payment core, signing claims, txn construction/validation | 005.2 | MERGED | VERIFIED_MOCK | PR #4 | merge `042d3cd` | — | — | — | — |
| **005.4.1** | Payment safety closeout (A1–A4) + Gate A1 checks (A1.1 absence coverage, A1.2 UTC exposure) | 005.4 | MERGED | VERIFIED_MOCK (CI 50432965943, 317/317; main CI 50433155082) | PR #4 | `f2b62bc`, `042b06b`; merge `042d3cd` | Gate A1 ✔ | historical 31-failure run unresolved (ENOSPC plausible, unproven) | — | 005.5 |
| 005.5 | Local TestNet signer (encrypted keystore, operator unlock) behind GuardedSigner; x402 submission adapter; indexer evidence adapter (A1.1) — offline | Gate A1 ✔ | MERGED | VERIFIED_OFFLINE (not VERIFIED_TESTNET): CI 50434441572 (initial, 340/340), 50437236619 (closeout `76353fa`, 347/347) | PR #8 | `799a030` + closeout; merge `4d46b6a` | Gate A2 ✔ (owner, 2026-12-19; closeout checklist §6f) | production algod `ChainParamsSource` and HTTP transport not implemented; live procedure NOT EXECUTED | **live: Gate E1 (accounts, funding, unlock, one payment)** | 005.6 |
| 005.6 | `activate_rental`, `operate_device`, `release_rental` | Gate A2 ✔ | MERGED (PR #9, merge commit `2d01b71`, main CI 50572566525 ✔; Gate A3-R ✔) | VERIFIED_MOCK: `apps/rental-mcp/test/lifecycle.test.ts` (real rental-server + device-sim on loopback, mock facilitator/chain, MockSigningBackend) | Draft PR `feat/mcp-lifecycle` | see PR | Gate A3: one provider reserve → pay → use → release via MCP (mock, then approved TestNet) = **fallback demo** | ~~stdio entry point does not wire the lifecycle tools yet~~ (resolved by 010.1: the lifecycle tools are wired in mock mode; live mode still needs Gate E1); lost activation response fixed by provider-side token rotation (A3-P1-1, `POST /rentals/{id}/access-token/rotate`, 2026-12-20; Gate A3-R ✔); renewal: provider HTTP API only, no agent tool (Task 012) | 009.1 |
| 005.7 | Live network adapters: algod ChainParamsSource, HTTP ProviderTransport, indexer client (A1.1), facilitator client, USDC opt-in builder + readiness, gated operator CLI, `createLiveAdapters` — offline | Gate A2 | MERGED (PR #10, merge commit `54d526b`, main CI 50572239390 ✔; Gate A4-R ✔) | VERIFIED_OFFLINE (mock HTTP only) | feat/live-adapters | — | Gate A4: adapters verified offline against mocked algod/indexer/facilitator/provider; PR #10 remediation (2026-12-20): opt-in via `asset_optin` intent through GuardedSigner + journal (A4-P2-1/2) | Gate A2 | **live: Gate E1** (accounts, funding, opt-in, one payment) | Gate E1 |
| **006.1** | Revised MVP spec, ADRs, roadmap, 007.1 spec | 006 | APPROVED (merge recorded in the next roadmap update) | — | PR #5 | — | Gate B1 ✔ (2026-12-19) | — | — | 007.1 |
| 007.1 | Chain-independent composition domain | Gate B1 ✔ | MERGED | VERIFIED_MOCK (CI 50437215479 PR + 50437211601 push on `6a3ead3`, 384/384; earlier 50434394603) | PR #7 | `6738b18`, `6a3ead3`; merge `bd6ded6` | Gate C1 ✔ (owner, 2026-12-19) | — | — | 007.3 |
| 007.2 | Independent provider configuration (3 instances) + local multi-process launcher | Gate B1 ✔ | MERGED | VERIFIED_MOCK (CI 50434086700/50434092899 for `1f2f65c`; `a09d84b` (launcher) CI 50437208533/50437213804 green) | PR #6 | `1f2f65c`, `a09d84b`; merge `478f035` | Gate C2 ✔ (evidence: `provider-instances.test.ts`, `providers-launcher.test.ts`) | — | network/USDC shared by design (MVP); SIGKILL of the launcher cannot reap its children | 007.3 |
| 007.3 | Generic Composite Provider + orchestration (mock settlement) | C1 ✔, C2 ✔ | MERGED (PR #11, squash `aecde92`, main CI 50572999671 ✔; Gates C3-R, I1, C3-F1, C3-F2 ✔) | VERIFIED_MOCK (local full suite; CI: see PR #11 / audit log) | PR #11 `feat/composite-provider` | `e5cd487` + remediation commit (see audit log) | Gate C3-R: composite lifecycle (mock) + outcome classification, acquisition deadline/RECOVERY_REQUIRED, write-ahead refunds, encrypted secrets/0600 — evidence `gate-c3.test.ts`, `remediation-c3.test.ts`, `depth-two.test.ts` | owner review at Gate C3-R | mock settlement only; refund default manual; lost component token recovered by rotation (C3-F1); refund independent of component releases, agency loss recorded (C3-F2); L3 recursion tests on PR #12; see `docs/architecture/composite-provider.md` §Limitations | 007.4 |
| 007.4 | Depth-two composition — Rentals of Rentals (mock) | C3 | MERGED (PR #14 replacing #12, squash `83610d2`, main CI 50573745741 ✔; Gates C4-R, C4-F1 ✔; Gate E1 not authorized) | VERIFIED_MOCK (local full suite ×3; CI: see PR #12 / audit log) | PR #12 `feat/rentals-of-rentals` | see audit log | Gate C4-R / C4-F1 / I1: depth two with manifest/quote/commitment versioning, fail-closed propagation, L3 recovery — evidence `gate-c4.test.ts`, `remediation-c4.test.ts`, `remediation-c4f1.test.ts`, `recovery-l3.test.ts` | owner review | mock settlement only; same limitations as 007.3; material manifest changes need a restart to be adopted; no standalone mock-network process for the multi-process demo | 008.3 |
| **010.1** | MCP runtime integration (Gate D1 of Task 010; not the 008.x "Gate D1"): explicit `PAYG_PAYMENT_MODE=mock\|live` (live refused), lifecycle tools wired in the real stdio binary, ephemeral in-memory mock key, loopback-only network guard, required loopback `FACILITATOR_URL`/`ALGOD_URL`/`INDEXER_URL` for providers, loopback mock facilitator (`start:mock-facilitator`), journal inspection (`mcp:journal`) | 007.4, PR #13 | MERGED (PR #16, merge commit `d36ead4`, main CI 50635088144 ✔; Task 010 Gate D1 ✔ owner-approved 2026-12-20; payment-core diff 0) | VERIFIED_MOCK: `apps/rental-mcp/test/runtime-d1.test.ts` (real MCP binary + real MCP client over stdio, real rental-server, device-sim and mock facilitator processes on 127.0.0.1) | PR #16 (merged) | see PR | Task 010 Gate D1 ✔ | payment core unchanged (`git diff origin/main -- apps/rental-mcp/src/payments/` empty) | mock key is per process: a reservation held before an MCP restart cannot be activated by the new process (intent binding refuses it before signing) | 010.2 (D2 Local E2E, after D1 approval) |
| **010.2** | Local recursive E2E (Gate D2 of Task 010): `npm run demo:up` (mock facilitator, venue/AV/livestream/ads primitives via `providers:up`, Composite B event-production, Composite A media-campaign; separate processes, DBs, payTo and secrets; 127.0.0.1 only; clean SIGINT/SIGTERM shutdown), real MCP binary as the customer (SDK client over stdio, standard tools only), drills (lost activation response → rotation; MCP SIGKILL after signing → byte-identical recovery; component unavailable → refund path + independent releases), loopback guard + recorder in every process, `npm run demo:e2e` transcripts in `docs/demo/` | 010.1 | MERGED (PR #19, merge commit `465fb08`, main CI 50713521567 ✔; Task 010 Gate D2 ✔ owner-approved 2026-12-21; payment-core diff 0) | VERIFIED_MOCK: `apps/e2e/test/d2-e2e.test.ts` (CI), `docs/demo/d2-run-{1,2,3}.json` | PR #19 (merged) | see PR | Task 010 Gate D2 ✔ | payment core unchanged (`git diff origin/main -- apps/rental-mcp/src/payments/` empty) | customer refund stays owed with `ManualRefundSettlement` (never REFUNDED without tx evidence); `providers:up` children share one env (each reads only its own secret var) | Gate E1 (separate owner authorization) |
| **011.0** | Task 011 Phase 0, trust & correctness: MOCK evidence never presented as chain evidence (provider `settlementMode`, `evidence_source 'mock'` + DB migration v3, no explorer URL/round); `mode` marker on every MCP result, provider/composite views, `mcp:journal`, D2 transcripts; MCP server instructions; policy refusals name the violation (`POLICY_MISSING`, limits); `demo:up` writes a DEMO/MOCK customer policy | 010.2; owner approval of Task 011 Phase 0 (2026-12-21) | MERGED (PR #22, merge commit `6e66279`, main CI 50748730664 ✔; owner-approved 2026-12-21; verdict PASS WITH LIMITATIONS; payment-core diff 0) | VERIFIED_MOCK: `apps/rental-server/test/mock-evidence-011.test.ts`, `apps/rental-mcp/test/lifecycle.test.ts` (Task 011.0 tests), `apps/e2e/test/d2-artifacts.test.ts`, `d2-e2e.test.ts`; `docs/demo/d2-run-{1,2,3}.json` regenerated | PR #22 (merged) | see PR | Task 011 Phase 0 ✔ | payment core unchanged (`git diff origin/main -- apps/rental-mcp/src/payments/` empty); TESTNET/MAINNET reserved and refused | — | Task 011 Phase 1 (separate PR, after Phase 0 approval) |
| **011.0a** | CI test reliability: node:test `--test-timeout=120000` (test-execution limit), in-process diagnostic timeouts in `remediation-c3.test.ts` + `Endpoint` start/stop bound (10 s), GitHub Actions `timeout-minutes` (step 12 / job 20) as the final guard; `Endpoint.start` rejects on bind error (fixes a reproduced `freePort()` → EADDRINUSE hang); teardown resource diagnostics (`PAYG_TEST_DIAG=1`). Test harness and CI config only | 011.0 | MERGED (PR #24, merge commit `4d09f4a`, main CI 50789950313 ✔; owner-approved 2026-12-21; PASS WITH LIMITATIONS: CI hang not reproduced, cause plausible not proven) | — | PR #24 (merged) | see PR | CI reliability ✔ | no production code; payment-core diff 0 | — | Task 011 Phase 1 plan (Draft) |
| **011.1A** | Task 011 Phase 1A, rental visibility: shared read model (`rental-domain/read-model.ts`); composite `GET /rentals/:id/composition` (renterKey-authorized, recursive with own downstream credentials, bounded, LIVE/STALE/UNKNOWN, disclosure matrix); read-only MCP tools `list_rentals`, `get_composition`, `get_payment_evidence`, `get_policy` (outputSchema, readOnlyHint, mode MOCK) | 011.0a; owner approval of Phase 1 plan D1–D3 (2026-12-21) | MERGED (PR #28, merge commit `4b04929`, main CI 50811593867 ✔; owner-approved 2026-12-21; port fix PR #27 merged first as `a157389`, main CI 50809486511 ✔) | VERIFIED_MOCK: `apps/e2e/test/p1a-visibility.test.ts` (Gates V1–V4, real topology + real MCP binary), `apps/composite-provider/test/composition-011-1a.test.ts`, `apps/rental-mcp/test/read-tools.test.ts`; `docs/demo/p1a-visibility-run.json` | PR #28 (merged) | see PR | Gates V1–V5 | payment core and GuardedSigner unchanged; no new write path; GET only | — | Phase 1B dashboard (after owner review) |
| **011.1B** | Task 011 Phase 1B, local dashboard: `npm run dashboard` (separate process, 127.0.0.1, GET only, Host/Origin checks, no CORS, CSP) over the same `RentalReader` as the MCP read tools; recursive tree with expandable nodes, provider states, LIVE/STALE/UNKNOWN, payment evidence, refund and release obligations, fixed MOCK banner; 5 s non-overlapping polling, manual refresh, OUTDATED on a failed refresh | 011.1A; owner approval of Phase 1B plan + B-D1–B-D3 (2026-12-21) | MERGED (PR #31 → `2a19201`, main CI 50942794657) | VERIFIED_MOCK: `apps/e2e/test/p1b-dashboard.test.ts` (B1–B4, B6 on the real topology, headless Chromium); `docs/demo/dashboard/*.png` | feat/011-1b-dashboard | head `98dfd5c` | Gates B1–B6 PASS; review fixes (HEAD → 405, malformed rentalId → 400) | payment core and GuardedSigner unchanged; no write path; no automatic payment or release | — | Phase 1C (Claude Code plugin + Codex) |
| **011.1C** | Task 011 Phase 1C, AI integration: one `payg-rentals` plugin for Claude Code and Codex (two manifests, shared skill and launcher) over the existing `payg-rental` MCP server; `npm run payg:up` writes private loopback-only MOCK profiles (`demo`, `readonly`); stand-in `get_setup_status` when PAYG is not running; no new payment path | 011.1B; owner approval of the Phase 1C plan (PR #33) and C-D1–C-D4 (2026-12-22) | MERGED (PR #34, `e47bb70`) | VERIFIED_MOCK: `apps/e2e/test/p1c-integration.test.ts` (C1–C5, C6a real-CLI clean install); recorded real sessions `docs/demo/agent/` (C6b) | feat/011-1c-ai-integration | e47bb70 | Gates C1–C7 | payment core, GuardedSigner and policy unchanged; MOCK only | — | — |
| 008.1 | Shared financial authority, exposure ledger, refund liquidity | C3, Gate A1 ✔ | NOT_STARTED | — | — | — | Gate D1: budget + solvency invariants | — | — | 008.2 |
| 008.2 | Back-to-back settlement integration | D1 | NOT_STARTED | — | — | — | Gate D2: full mock settlement with the approved payment core | — | — | 008.3 |
| 008.3 | Twelve failure and recovery scenarios | D2, C4 | NOT_STARTED | — | — | — | Gate D3: all pass (deterministic barriers) | — | — | 009.1 |
| 009.1 | TestNet readiness (accounts, funding, policies, max exposure, evidence script) | D3, A3 | NOT_STARTED | — | — | — | Gate E1: owner approves the exact plan | — | **accounts, funding, secrets, live calls** | 009.2 |
| 009.2 | Live TestNet acceptance (7 steps, 4 edges) | E1 | NOT_STARTED | — | — | — | Gate E2: verified live evidence | — | — | 009.3 |
| 009.3 | Demo, README, submission | E2 | NOT_STARTED | — | — | — | Gate E3: owner approves submission | — | — | — |

## Schedule (target, re-estimated 2026-12-19)
| Date | Payment track | Composition track |
|---|---|---|
| Dec 19 | 005.4.1 ✔ (pending review) | 006.1 ✔ (pending review) |
| Dec 20–21 | 005.5 signer (after Gate A1) | 007.1 domain ‖ 007.2 providers (after Gate B1) |
| Dec 22–23 | 005.6 primitive MCP | 007.3 Composite Provider |
| **Dec 24** | **Checkpoint:** live single-provider path ready? | 007.4 depth two |
| Dec 25–26 | single-provider TestNet run (approved) | 008.1–008.2 |
| Dec 27 | 009.1 readiness | 008.3 |
| Dec 28–29 | 009.2 live run (approved) | evidence |
| Dec 30 | 009.3 recording + submission | |

**Buffer:** none. Every owner gate that takes more than about half a day moves the end date.

**Dec 24 checkpoint rule:** if the live payment path or the primitive MCP lifecycle is not ready, finish the single-provider live demo first. Composition is then shown with mock evidence only, clearly labeled.
