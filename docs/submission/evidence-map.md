# Evidence map: every submission claim and its proof

Each claim in [README.md](README.md) and [demo-script.md](demo-script.md) is listed with the file, test, PR, commit and, where one exists, the transaction id. **Category MOCK means simulated settlement by a local x402 mock facilitator: nothing was sent to a blockchain.** Only the row marked **TestNet (real)** is a blockchain transaction. Commit SHAs are the merge (or squash-merge) commits on `main`.

Re-run everything: `npm ci && npm run typecheck && npm run lint && npm run build && npm test && npm run demo:e2e` (Node ≥ 22.13).

## Composable resource rentals (rentals of rentals)

| Claim | Test / command | Recorded artifact | PR · commit | Category |
|---|---|---|---|---|
| A package is built by renting from other providers over the ordinary protocol; a package can contain a package (depth two) | `apps/composite-provider/test/gate-c4.test.ts` (1–5); `apps/composite-provider/test/depth-two.test.ts` | [d2-run-1.json](../demo/d2-run-1.json) (×3, gate "D2-B happy path") | #11 · `aecde92` (Gate C3); #14 · `83610d2` (Gate C4) | MOCK |
| The demo campaign is 6 providers: 2 composite, 4 independent | `npm run demo:e2e`; `apps/e2e/test/d2-e2e.test.ts` | [d2-run-1.json](../demo/d2-run-1.json) `topology`; [dashboard/2-rental-explorer.png](../demo/dashboard/2-rental-explorer.png) | #19 · `465fb08` (D2) | MOCK |
| A third level and cycles are refused before any hold is taken | `gate-c4.test.ts` (6a, 6b); `depth-two.test.ts` ("depth limit") | — | as above | MOCK |
| Resale must be explicitly allowed by the component's provider | `apps/composite-provider/test/gate-c3.test.ts` ("resale permission is explicit") | — | #11 · `aecde92` | MOCK |
| The same composite runs on Cloudflare Workers (Durable Objects, alarms), locally in Miniflare | `apps/cloudflare/test/cf3-d2-topology.test.ts` | — | #50 · `94bd6d5` | MOCK, local only |

## Payment tied to reservation and activation

| Claim | Test / command | Recorded artifact | PR · commit | Category |
|---|---|---|---|---|
| A payment intent is bound to the reservation and the provider quote; expiry = min(quote, hold) | `apps/rental-mcp/test/payments.test.ts` ("payment intent … is bound to the reservation") | — | #4 · `042d3cd` | MOCK |
| Activation only after settlement of the exact quote: verify → claim → settle → ACTIVE; an expired hold is never settled | `apps/rental-server/test/payments.test.ts` ("successful activation", "expired hold: 410") | — | #1 · `bbc230b` | MOCK |
| Mismatched on-chain details are never activated | `apps/rental-server/test/payments.test.ts` ("on-chain details that do not match are never activated") | — | as above | MOCK |
| A second renter is refused (`OCCUPIED`) before any payment; exactly one of two concurrent reservations wins | `apps/rental-server/test/concurrency.test.ts` (1, 1b, 1c) | — | as above | MOCK |
| Spending policy is deny-by-default; a policy denial produces 0 signatures | `apps/rental-mcp/test/payments.test.ts` ("spending policy"); `apps/rental-mcp/test/lifecycle.test.ts` ("no policy → PAYMENT_REJECTED … nothing signed"); gate C5 in `apps/e2e/src/integration-check.ts`, run by `apps/e2e/test/p1c-integration.test.ts` | — | Phase 1C, PR #34 · `e47bb70` | MOCK |
| Holds nest across layers and expire with nothing paid | `npm run demo:holds` (about 2 min) | [agent/p1c-holds-run.json](../demo/agent/p1c-holds-run.json) | #34 · `e47bb70` | MOCK |
| The agent cannot create its own payment path: `GuardedSigner` is the only signer | [payment-authorization.md](../architecture/payment-authorization.md); bundle scans `apps/cloudflare/test/cf*-bundle-scan.test.ts` | — | — | design + tests |

## Lifecycle accountability

| Claim | Test / command | Recorded artifact | PR · commit | Category |
|---|---|---|---|---|
| Full lifecycle through the agent interface: discover → reserve → pay → activate → use → release | `npm run demo:e2e`; `apps/rental-mcp/test/lifecycle.test.ts` ("A: discover → reserve → pay+activate → operate …") | [d2-run-1.json](../demo/d2-run-1.json), [d2-run-2.json](../demo/d2-run-2.json), [d2-run-3.json](../demo/d2-run-3.json) (all 8 gates PASS; [provenance](../demo/d2-runs-provenance.md)) | #9 · `2d01b71` (MCP lifecycle); #19 · `465fb08` (D2) | MOCK |
| The dashboard is read-only (GET only) and shows the same read model as the agent | `apps/e2e/test/p1b-dashboard.test.ts`; `npm run demo:dashboard` | [dashboard/](../demo/dashboard/) (9 screenshots), [p1b-dashboard-run.json](../demo/dashboard/p1b-dashboard-run.json) | #31 · `2a19201` (Phase 1B); #38 · `45368d8` (Operations Console) | MOCK |
| Real Claude Code and Codex sessions drive the lifecycle and agree with the dashboard on every turn | `PAYG_RECORD_REAL_AGENTS=1 npm run demo:agent` (sends prompts to Anthropic/OpenAI) | [agent/README.md](../demo/agent/README.md), [p1c-agent-sessions.json](../demo/agent/p1c-agent-sessions.json), screenshots in [agent/](../demo/agent/) | #34 · `e47bb70` | Real LLM sessions, MOCK payment |
| Every MOCK result is labelled; MOCK artifacts never carry chain evidence | `apps/e2e/test/d2-artifacts.test.ts`; `apps/rental-mcp/test/settlement-label.test.ts` | every file in `docs/demo/` | — | MOCK |
| Public site at payg.egpivo.dev: landing page, read-only dashboard at `/dashboard`, `/evidence` redirect; MOCK only, GET only, no login, rate-limited; a built-in MOCK demo renter seeds the rentals; `/mcp` and OAuth paths 404 | `npm run payg:cf-smoke` (`apps/cloudflare/test/cf6w-staging.test.ts`); `npm run payg:cf-preflight` | [cf6w-workers-deploy.md](../operations/cf6w-workers-deploy.md) | #56 · `7986a7b`; #57 · `4ed06a9`; #61 (public read-only mode); #63 (landing); #64 (icons) | MOCK |
| Real Claude Code with the PAYG plugin, the same rental on the local dashboard, outage → recovery → release | the [final demo video](https://www.youtube.com/watch?v=whQJi_HeD0A) | [video/README.md](../demo/video/README.md) (scene list, take log) | Task 016 | Real agent session, MOCK payment |

## Failure-aware execution

| Claim | Test / command | Recorded artifact | PR · commit | Category |
|---|---|---|---|---|
| A provider outage shows as UNKNOWN / STALE / PARTIAL, never ACTIVE | `npm run demo:visibility`; `apps/e2e/test/p1a-visibility.test.ts` (V2) | [p1a-visibility-run.json](../demo/p1a-visibility-run.json); [dashboard/6-outage-partial.png](../demo/dashboard/6-outage-partial.png) | #28 · `4b04929` (Phase 1A) | MOCK |
| Recovery is observed, not assumed: after restore, every layer LIVE, COMPLETE, ACTIVE | scripted MCP run (Task 012) | [agent/t012-outage-restore-release-run.json](../demo/agent/t012-outage-restore-release-run.json) steps 3–6 | #36 · `58da054` | MOCK |
| A crash right after signing recovers the same payment bytes; no second payment | `npm run demo:e2e` (drill B "MCP SIGKILL after signing"); `apps/rental-mcp/test/payments-restart.test.ts` | d2-run files, gate "D2-C drill B" | #4 · `042d3cd`; #19 · `465fb08` | MOCK |
| A lost activation response is recovered by token rotation; one signature, one settlement | `apps/rental-mcp/test/lifecycle.test.ts` ("A3-P1-1"); `apps/composite-provider/test/recovery-l3.test.ts` | d2-run files, gate "D2-C drill A" | — | MOCK |
| A composite crash mid-orchestration reconciles without duplicate component payments, at both levels | `gate-c3.test.ts` ("crash mid-orchestration"); `gate-c4.test.ts` (8a, 8b) | — | #11 · `aecde92`; #14 · `83610d2` | MOCK |
| An unavailable component refuses the whole package before the customer pays; acquired holds are released | `gate-c3.test.ts` ("component unavailable at reservation"); `gate-c4.test.ts` (9) | d2-run files, gate "D2-C drill C" | #11 · `aecde92`; #14 · `83610d2`; #19 · `465fb08` | MOCK |
| A leaf lost while ACTIVE: inner REFUND_DUE, outer fails closed and records its own refund obligation | `gate-c4.test.ts` (7) | — | #14 · `83610d2` | MOCK (refund recorded, **not paid**) |
| The TestNet indexer path never over-claims: a partial answer is `unknown`, never `absent` | `apps/rental-mcp/test/indexer-next-token.test.ts` | [e1/reread-after-fix/](../operations/evidence/e1/reread-after-fix/README.md) | #46 · `de87ac2` | unit tests + TestNet re-read |

## Verified release obligations

| Claim | Test / command | Recorded artifact | PR · commit | Category |
|---|---|---|---|---|
| Release travels down the whole tree; every layer ENDED, every release obligation `done` with evidence | `npm run demo:e2e`; scripted run (Task 012) | [agent/t012-outage-restore-release-run.json](../demo/agent/t012-outage-restore-release-run.json) steps 7–8; [dashboard/9-after-release.png](../demo/dashboard/9-after-release.png) | #36 · `58da054` | MOCK |
| A provider down during release: the obligation is persisted and completed after it comes back, also after a composite restart | `gate-c3.test.ts` ("provider down during release") | — | #11 · `aecde92` | MOCK |
| Release revokes access immediately; a repeated release returns the stored result; concurrent releases agree | `apps/rental-server/test/lifecycle.test.ts` ("token valid while ACTIVE; release revokes immediately"); `concurrency.test.ts` (5) | — | — | MOCK |
| The agent's release is refused while the activation payment outcome is unknown | `apps/rental-mcp/test/lifecycle.test.ts` ("A3 review P2") | — | — | MOCK |
| The same release obligations hold on Workers alarms (local Miniflare) | `apps/cloudflare/test/cf3-alarms.test.ts`, `cf3-drills.test.ts` | — | #50 · `94bd6d5`; #54 · `2a954ee` | MOCK, local only |

## Real blockchain evidence

| Claim | Proof | PR · commit | Category |
|---|---|---|---|
| **One single-provider rental ran end to end on Algorand TestNet through the PAYG MCP tools** (reserve → policy check → pay → activate → use → release), 2026-12-26, rental `rnt_eb7f1b4c-69fb-4f01-8931-d385b02ba76d` | Payment tx **`5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ`** ([Lora](https://lora.algokit.io/testnet/transaction/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ)), round 70587431, 0.05 TestNet USDC (ASA 10458941), payer fee 0 (sponsored by the facilitator fee payer). Raw indexer responses with SHA-256 in [e1/MANIFEST.txt](../operations/evidence/e1/MANIFEST.txt); MCP transcript [e1/mcp-rental-run.log](../operations/evidence/e1/mcp-rental-run.log) | **#45 · `345248a`** | **TestNet (real)** |
| USDC opt-ins for payer and provider | [`V2U5RUPE…UZHA`](https://lora.algokit.io/testnet/transaction/V2U5RUPE3MVCXPH6CE34XTGNZIN5S3NO3NNCPYFKEKBNKRZ7UZHA) (payer), [`BGL2QFZL…Q7PQ`](https://lora.algokit.io/testnet/transaction/BGL2QFZLSMGP7IXMS7OHP7PWGF4EQRCDIGWA2SJNKGL4ENO4Q7PQ) (provider) | #45 · `345248a` | TestNet (real), setup |
| TestNet code path (signer, live adapters, settlement label), offline tests | `apps/rental-mcp/test/testnet-slice-014a.test.ts`, `testnet-signer.test.ts`, `live-adapters.test.ts` | #39 · `9a2cc9e`; endpoints #43 · `65113d1` | offline tests |
| Phase 0: two bare x402 USDC transfers on TestNet | [phase0-results.md](../research/phase0-results.md) (spike code outside this repo; not a rental) | — | TestNet, **not rental evidence** |

## Not claimed (and why)

| Not claimed | Why |
|---|---|
| Production readiness | Prototype. Agent runtime and providers on loopback; the public site is MOCK and read only. |
| Real third-party providers | All providers (device, venue, AV, livestream, ads) are simulated. |
| Real payments beyond the one TestNet rental | No MainNet; recursive packages, recovery and refunds are MOCK only. |
| Refund settlement | Refunds are recorded as owed (REFUND_DUE). The MOCK runtime uses a manual backend that never submits (`apps/composite-provider/test/refund-evidence-011.test.ts`, "no refund backend (manual default) → owed"). |
| Renewal by agents | No MCP tool exposes renewal. |
| Remote MCP in production | Remote MCP and OAuth exist only in local Miniflare tests (#51); they are not deployed. |
