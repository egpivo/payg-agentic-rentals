# Task 012: PAYG Product Positioning and Hackathon Packaging Assessment

Read-only assessment, 2026-12-23, reviewed by the owner. No source, demo or infrastructure changes. No TestNet, MainNet, wallets or keys.

**Owner decisions (2026-12-23):**
- Positioning accepted: "Renting is a lifecycle, not a payment." The three selling points are reservation-bound payments, recursive rentals and a verifiable lifecycle.
- **Gate E1 is not authorized.** No wallets, keys, TestNet or MainNet, and no claim of an on-chain rental.
- This documentation-only PR is approved.

## 0. Baseline

- **main:** `5d053f7` (PR #35, docs closeout). It sits on `e47bb70`, the merge of PR #34.
- **CI:** main run 51206880145 at `e47bb70` and main run 51212041828 at `5d053f7`, both successful.
- **Tests:** a clean clone at `e47bb70` passed 646/646 three times. `demo:e2e` passed three times; `demo:visibility`, `demo:dashboard`, and `npm audit` (0 vulnerabilities) also passed.
- **Roadmap:**
  - 004 to 011.1C are MERGED and VERIFIED_MOCK.
  - 005.5 (TestNet signer and keystore) and 005.7 (live adapters) are MERGED but VERIFIED_OFFLINE only.
  - 008.x and 009.x (TestNet readiness, Gate E1, live acceptance, submission) are NOT_STARTED.
  - **Stale row:** 005.6 still says the MCP stdio entry point does not wire the lifecycle tools. That has been false since 010.1.

## 1. Executive assessment

PAYG has a real, well-tested **local** system. An AI agent can find a resource, reserve it, pay for it through a policy-guarded signer, activate it, use it, and release it, all through one MCP interface.

- The same lifecycle composes recursively: a composite provider rents from other providers, including another composite. Each level has its own holds and release obligations, and records any refund it owes. Refund **settlement** is not implemented in the MOCK runtime (see section 9).
- Recovery after crashes, idempotent retries, and honest UNKNOWN and PARTIAL states are tested, not just claimed.
- Claude Code and Codex both drive it end to end. A read-only dashboard shows the same state.

**The largest gap is evidence category.** Every lifecycle demonstration settles through a **mock facilitator**.

- The only real TestNet activity is two bare 0.01 USDC x402 transfers from the Phase 0 spike. That spike ran outside this repo and outside the rental lifecycle.
- PAYG targets the **AlgoBharat Regional Hackathons** (Agentic Commerce track); see `docs/research/hackathon-requirements.md`. One of its verified judging criteria is "proof of transactions on TestNet or MainNet". The current version does not meet that criterion for a rental.
- *Correction:* the first draft of this assessment cited the separate Algorand **Global x402 Challenge**, whose rules required a MainNet paid endpoint. That rule belongs to a different competition. The verified AlgoBharat source states no MainNet entry requirement, and the DoraHacks rules page could not be fetched.
- The packaging must therefore lead with lifecycle management and say "MOCK settlement" plainly.

## 2. Capability matrix

Five statuses:
- S1: implemented and tested
- S2: demonstrated with MOCK payment
- S3: demonstrated on TestNet
- S4: designed but not implemented
- S5: not deployed or production-ready

**S5 applies to every row.** Everything is loopback-only, and `PAYG_PAYMENT_MODE=live` is refused (`apps/rental-mcp/src/config.ts`, exit 4). There is no deploy job.

| Capability | Status | Notes |
|---|---|---|
| Discovery and availability | S1, S2 | `list_resources` and `get_resource`; rental-server `GET /resources` |
| Reservation | S1, S2 | `reserve_resource`; exclusivity through a DB partial unique index; renter-bound requestId |
| Payment authorization | S1, S2 | `GuardedSigner` plus `evaluatePolicy`; journal states proposed, authorized, signed, submitted, confirmed, unknown, rejected; policy denial means 0 signatures (Gate C5) |
| Algorand USDC settlement | S1 with mock facilitator. **S3 for bare transfers only** (2 spike txids). Lifecycle on TestNet: **none** | Live keystore, txn builder, and facilitator adapters exist but have only been tested offline or against mocked HTTP |
| Resource activation | S1, S2 | `activate_rental`: HTTP 402, then pay, then ACTIVE |
| Resource usage | S1, S2 | `operate_device` against a **simulated** device (device-sim) |
| Renewal | Provider HTTP API: S1 (mock), **not exposed to agents**. Agent, MCP, and composite level: **S4** | Do not demo or claim agent renewal. The earlier storyboard (scene 8) described a `renew_rental` tool that does not exist. Task 012 removed that unsupported claim, and the current `docs/demo/demo-storyboard.md` has no renewal step |
| Return and release | S1, S2 | `release_rental`; independent release per component; hold expiry to EXPIRED with 0 signatures (`p1c-holds-run.json`) |
| Idempotency and retries | S1, S2 | Replay, CONFLICT on altered parameters, concurrent retries, never re-sign an unknown payment |
| Recovery after interruption | S1, S2 | MCP killed with SIGKILL after signing recovers the byte-identical payment (d2 drill B); composite crash and write-ahead intents |
| Recursive rentals | S1, S2 | Depth two: media-campaign, then event-production, then four primitives (6 providers) |
| RentalBase, AccessLib, SplitLib | **Not implemented in this repo** | Solidity contracts from the author's earlier PAYG protocol (`docs/research/original-payg-architecture.md`). Their design ideas (exclusive holds, access windows, splitting across providers) are **ported to TypeScript**. No Solidity contract is in this repo or deployed by it |
| x402 integration | S1, S2 | `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, and `PAYMENT-RESPONSE` through `@x402/core` and `@x402/avm` (ExactAvmScheme); facilitator verify and settle are called manually. Composites pay downstream 402s with `x402Client` |
| Claude Code and Codex | S1, S2 | One plugin, two manifests, shared skill and launcher; 11 MCP tools; real-CLI clean install test; recorded real sessions |
| Dashboard and evidence | S1, S2 | Loopback, GET only, CSP; shared read model; Playwright screenshots |
| Provider integration | S1, S2 (simulated providers only) | Three independent provider instances plus a generic composite. **No real third-party provider** |

## 3. Competitive comparison

**Harvo and Crowd Tax: pending verification.** No reliable public information was found. Searches covered Algorand x402 hackathon recaps, Devpost and GitHub, and neither name appears among the Berlin x402 hackathon winners. This is **not** a completed competitor study. Their capabilities must not be described until sources are supplied.

The DoraHacks build listing named other entries: ComputeX (pay-per-job GPU), TrustMesh, MandateGuard, AgentPay and others (see `hackathon-requirements.md`). These come from listing descriptions only, and their implementations were not reviewed.

| Alternative | User problem | Execution | Lifecycle | Limitation vs PAYG's niche |
|---|---|---|---|---|
| Generic x402 (Coinbase spec; Algorand through GoPlausible and `@x402/avm`) | Pay for one HTTP request without an account | 402, then a signed payment, then facilitator verify and settle; live on MainNet | One payment per request; no hold, activation, release, or refund state in the scheme as I read it | Anything that persists past one call is left to the application |
| API pay-per-use (e.g. Stripe metered billing) | Bill for usage | Provider meters, then invoices later | Billing only | Needs a human signup and a card; the agent sees no rental object |
| Subscription or resource rental (cloud VMs, SaaS seats) | Hold a resource for a period | Provision, use, deprovision | A full lifecycle, defined by each provider's own API and billed separately from the rental (general knowledge, not a survey) | Needs an account; release is typically an explicit user action |
| **PAYG** | An agent needs a time-bound resource, possibly a bundle of resources from several providers | reserve, then pay (x402, policy-guarded), then activate, use, release or expire | One state machine across payment and resource, recursive, with refund and release obligations | MOCK settlement; simulated providers; no renewal for agents |

Sources: algorand.co/blog/agentic-commerce-x402-hackathon-berlin-recap, algorand.co/global-x402-challenge, dev.algorand.co/resources/x402-on-algorand, docs.x402.org/core-concepts/facilitator. The pay-per-use and rental rows rest on general knowledge.

## 4. Positioning

> "An AI agent can rent a resource, pay for it, use it, and release it through one managed lifecycle."

This sentence is accurate for the current implementation, with MOCK settlement.

- **Primary user:** someone who builds AI agents that need real-world or metered resources by the time slot, such as devices, venues, streaming slots, or compute. A secondary user is a provider who wants to sell to agents without accounts.
- **Concrete problem:** x402 lets an agent pay for a single request, but renting is a lifecycle.
  - The agent must hold a resource before paying.
  - It needs confirmation of what it actually received.
  - It must give the resource back, and know what refund it is owed when part of a bundle fails.
  - It must not pay twice after a crash.
  - x402 covers the payment step only. In the services reviewed here, the rest is left to each provider's application logic. This is not a market-wide survey.

**Three strongest differentiators:**
1. **One lifecycle tying payment to the resource.** A payment is only made against a held reservation. Release or expiry closes the obligation.
2. **Recursive composition with honest partial states.** A bundle is just another provider. Components are acquired and released independently, and a refund owed is recorded as an obligation. UNKNOWN, STALE, and PARTIAL are never reported as ACTIVE.
3. **Payment safety that agents cannot bypass.** Policy and `GuardedSigner` decide; the agent's prompt does not. A crash after signing resubmits the exact same bytes, so there is no double payment.

| Genuinely innovative | Ordinary engineering |
|---|---|
| Nested holds: each composite hold is the minimum child hold minus the settlement and activation budget | MCP tool wrappers |
| Read-only, renter-scoped recursive composition view in which providers disclose only public fields | Dashboard |
| Signing-claim and owner-resolution rules that prevent re-authorization when the outcome is unknown | REST CRUD and SQLite |
| | Plugin packaging |

## 5. Three-minute demo (existing capabilities only, MOCK)

**Setup (before recording):** `npm run payg:up`; install the plugin in Claude Code; open the dashboard. Every screen shows a MOCK banner.

| Time | User prompt | Agent actions | Expected result | Dashboard |
|---|---|---|---|---|
| 0:00–0:20 | (narration) "Agents can pay per request. Renting is harder." | | | Empty |
| 0:20–0:50 | "What can I rent for a launch campaign?" | `list_resources`, `get_resource` | media-campaign bundle; price shown as "(MOCK)"; operations listed | |
| 0:50–1:30 | "Rent media-campaign-01 and activate it." | `reserve_resource`, then `activate_rental` (402, then policy, then GuardedSigner, then settle), then `get_composition` | "6 providers: 2 composite, 4 independent; 4/4 leaves ACTIVE; payment confirmed (MOCK)" | Tree goes from HELD to ACTIVE; providers badge reads 6 · 2 · 4 |
| 1:30–1:55 | "Start the livestream." | `get_resource`, then `operate_device("event/livestream/start_stream")` | ok | |
| 1:55–2:15 | "Show the payment evidence." | `get_payment_evidence` | signed, submitted, confirmed, all labelled MOCK, with `explorerUrl: null` | Evidence panel |
| 2:15–2:40 | **Failure:** the livestream provider is killed; "What's the status?" | `get_composition` | livestream STALE/UNKNOWN; event and campaign PARTIAL; "1 component not currently confirmed"; **not** ACTIVE | Node turns amber; PARTIAL badge |
| 2:40–3:00 | "Release everything." | `release_rental` | Every level ENDED; release obligations done | Tree goes to ENDED |

**Optional closing slide:** a policy-denied profile results in PAYMENT_REJECTED with 0 signatures (Gate C5).

**Source of each step:** `docs/demo/agent/` (real recorded Claude Code and Codex sessions) and `docs/demo/dashboard/`.

**Not shown:** renewal, TestNet, and real devices.

## 6. Evidence inventory

| Claim | Source | Test | Artifact | Category | Independently verifiable? |
|---|---|---|---|---|---|
| Full lifecycle through the MCP binary | `apps/rental-mcp/src/server.ts` | `apps/e2e/test/d2-e2e.test.ts` | `docs/demo/d2-run-{1,2,3}.json` | MOCK | Yes, by re-running `npm run demo:e2e` |
| Recursive depth two | `apps/composite-provider/src/orchestrator.ts` | `depth-two.test.ts`, `gate-c4.test.ts` | d2-run, `dashboard/2-rental-tree-active.png` | MOCK | Yes, by re-running |
| No double payment after SIGKILL | `payments/journal.ts`, `signer.ts` | `payments-restart.test.ts`; d2 drill B | d2-run | MOCK | Yes, by re-running |
| Policy denial gives 0 signatures | `payments/policy.ts` | `p1c-integration.test.ts` C5 | — | MOCK | Yes, by re-running |
| Holds nest and expire with no payment | `composite-provider` config and holds | `p1c-integration.test.ts` (agent holds) | `docs/demo/agent/p1c-holds-run.json` | MOCK | Yes, with `npm run demo:holds` (about 2 min) |
| Partial and unknown states are never shown as ACTIVE | `packages/rental-domain/src/read-model.ts` | `p1a-visibility.test.ts` V2 | `docs/demo/p1a-visibility-run.json` | MOCK | Yes, by re-running |
| Real agents operate the lifecycle | `integrations/payg-rentals/` | `p1c-integration.test.ts` C1–C6a | `docs/demo/agent/p1c-agent-sessions.json` plus PNGs | Real LLM sessions, MOCK payment | Partly: transcripts can be read, but LLM output is not reproducible |
| x402 payment on Algorand TestNet | Phase 0 spike (outside the repo) | — | `docs/research/phase0-results.md:8` (2 txids) | **TestNet, bare transfer, not a lifecycle** | Yes for the on-chain transfer; **no** for its link to this code |

**Evidence-state vocabulary in code:**

| State | Where it lives |
|---|---|
| Signed, submitted, confirmed, unknown | journal `PaymentState`, `payments/journal.ts:19` |
| Activated | `RentalState` ACTIVE, `rental-domain/src/index.ts:7` |
| Released | ENDED with `end_reason=released` (`service.ts`), or EXPIRED; release obligations none, open, pending, done (`read-model.ts:43`) |
| Unknown | rental state UNKNOWN; `Freshness` UNKNOWN; acquisition UNKNOWN |
| Partial | `completeness` PARTIAL (`read-model.ts:108`); composite DEGRADED, REFUND_DUE, RECOVERY_REQUIRED |
| Refund recorded / submitted / confirmed | Refund status `owed`, `submitted` or `refunded` (`composition.ts`); `evidenceRecorded` only when `refunded`. **The MOCK runtime uses `ManualRefundSettlement` (`apps/composite-provider/src/settlement.ts:93`), which never submits.** In demos, refunds are only ever *recorded* (owed). *Submitted* and *confirmed* are reached only in tests with a mock refund backend (`refund-evidence-011.test.ts`) |

**Rule for all materials:** "signed" and "confirmed" in this project always mean MOCK unless a TestNet txid is shown.

## 7. Packaging

**One-line positioning:** "PAYG lets an AI agent rent a resource, pay for it, use it, and give it back — as one managed lifecycle, even when the resource is a bundle of other rentals."

**Landing page hero:**
- Headline: "Renting is a lifecycle, not a payment."
- Sub-headline: "PAYG gives AI agents one interface to reserve, pay (x402 on Algorand), activate, use and release resources — across providers, with crash-safe payments and honest partial states."
- CTA: "Try it in Claude Code or Codex (local, MOCK settlement)."
- Visual: a dashboard tree screenshot.

**Simplified architecture:**
```
Claude Code / Codex ──MCP──► PAYG MCP server ──► Policy + GuardedSigner (only payment path)
                                   │  x402 (402 → signed payment → facilitator*)
                                   ▼
                   Composite provider ──► Composite provider ──► primitive providers
                                   │
                          Dashboard (read-only, same read model)
* mock facilitator today; Algorand TestNet path built, not yet executed
```

**README outline:**
1. What it is, in one line, with the MOCK banner
2. 3-minute quickstart (`payg:up`, then install the plugin, then the sample prompts)
3. The lifecycle (a diagram of the states)
4. Rentals of rentals
5. Payment safety (policy, GuardedSigner, crash recovery)
6. Evidence and how to verify it (the table from section 6)
7. Status and limitations (the capability matrix)
8. Architecture and repo map
9. Development and tests

**Submission narrative (draft):**
- **The problem.** Agents can now pay per HTTP request with x402. But much of what an agent needs — a device, a venue slot, a livestream, a bundle of all three — is *rented*. It must be held, paid for, activated, used, and returned. A failure halfway must leave a recorded refund obligation, not a silent loss. (In this prototype refunds are recorded, not paid.)
- **What PAYG does.** It gives agents one MCP interface for that whole lifecycle. It composes recursively: a campaign bundle rents an event bundle that rents four independent providers, through the same protocol.
- **Payment safety.** Payments go only through a policy-checked signer. A crash after signing recovers the exact same payment instead of paying twice. Uncertain states are reported as UNKNOWN or PARTIAL, never as ACTIVE.
- **What we built and tested.** Claude Code and Codex drive the full flow, and a dashboard shows the same state.
- **Honest status.** Settlement in the demo uses a mock x402 facilitator. Our Phase 0 spike settled real USDC over x402 on Algorand TestNet (two transfers), and the live signer path is built, but we have not yet run the full rental lifecycle on TestNet.

*Submission note:* if the hackathon accepts prototype submissions, submit this MOCK version with the status stated as above. If on-chain proof is a hard eligibility rule, do not describe the current version as meeting it.

## 8. Prioritized packaging roadmap (documentation and demo only)

1. ~~Owner decision on Gate E1~~: **not authorized** (2026-12-23). Submit as MOCK, clearly labelled. Chain readiness will be assessed separately later.
2. README rewritten in the owner's ten-section order. Stale text fixed in this PR: roadmap row 005.6, `demo-storyboard.md` and `hackathon-requirements.md`.
3. Record the 3-minute video following section 5. Show the MOCK banner on screen.
4. Create a one-page evidence document (section 6) linked from the README.
5. ~~Update `hackathon-requirements.md`~~ (done in this PR).
6. Optional: a static landing page (no deployment without approval).

## 9. Limitations and unsupported claims

**Do not claim:**
- That refunds are paid, submitted or confirmed (in the MOCK runtime they are recorded as owed only)
- That all five PAYG rental models are implemented (only exclusive time-bound slots and bundles of them are demonstrated)
- An on-chain or TestNet rental lifecycle
- Renewal by agents
- RentalBase, AccessLib, or SplitLib in this codebase
- Real devices or third-party providers
- Production readiness or any deployment
- Adoption or users. Test counts are engineering evidence only.

**Other limitations:**
- Harvo and Crowd Tax could not be assessed.
- Recorded agent sessions contain two wording slips, annotated in `docs/demo/agent/README.md`.
- Composition depth has been tested to two levels.
