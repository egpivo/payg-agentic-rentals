# Submission package: PAYG Agentic Rentals

For the AlgoBharat Regional Hackathons, Agentic Commerce (x402 & Agentic Payments) track ([requirements](../research/hackathon-requirements.md)). **The owner reviews this before anything is submitted.** Items marked *(owner)* are open decisions; see [Open questions](#open-questions-for-the-owner).

| | |
|---|---|
| Repository | https://github.com/egpivo/payg-agentic-rentals *(private today; it becomes public only with owner approval)* |
| Live dashboard (MOCK) | https://payg.egpivo.dev *(MOCK data only; behind Cloudflare Access today, public only if the owner decides; see [Dashboard](#the-public-dashboard))* |
| TestNet rental, on a public explorer | [`5EZLVJU5…7LWQ`](https://lora.algokit.io/testnet/transaction/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ) (PR [#45](https://github.com/egpivo/payg-agentic-rentals/pull/45)) |
| x402 endpoint | `POST /rentals/:rentalId/activate` on each provider ([`apps/rental-server/src/app.ts:75`](../../apps/rental-server/src/app.ts)); see [x402 endpoint](#x402-endpoint) |
| TestNet tx id | [`5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ`](https://lora.algokit.io/testnet/transaction/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ) |
| Demo script (3 min) | [demo-script.md](demo-script.md) |
| Evidence for every claim | [evidence-map.md](evidence-map.md) |
| Demo video | *(owner)* YouTube link; the video and its notes are in Draft PR [#37](https://github.com/egpivo/payg-agentic-rentals/pull/37) |

## One line

Most x402 projects make one call payable. PAYG manages what an agent rents: hold → pay → use → release, even when the rental is built from other rentals.

**PAYG lets AI agents rent resources, including rentals built from other rentals, with payment tied to activation and every release accounted for.**

Short form for the form's tagline field: *Renting is a lifecycle, not a payment.*

## x402 endpoint

| | |
|---|---|
| Endpoint | `POST /rentals/:rentalId/activate` on a provider rental server ([`apps/rental-server/src/app.ts:75`](../../apps/rental-server/src/app.ts)) |
| Without payment | HTTP **402** with a `PAYMENT-REQUIRED` header for the exact quote of the held rental ([`apps/rental-server/src/service.ts:436-438`](../../apps/rental-server/src/service.ts)) |
| With payment | The `PAYMENT-SIGNATURE` header is verified and settled through the x402 facilitator ([`apps/rental-server/src/payments.ts`](../../apps/rental-server/src/payments.ts), `settle`); on success the rental becomes ACTIVE and the answer carries `PAYMENT-RESPONSE` |
| Test | `apps/rental-server/test/payments.test.ts` ("unpaid request gets 402 with a decodable PAYMENT-REQUIRED for the exact quote", "successful activation: verify → claim → settle → ACTIVE") |
| TestNet evidence | Tx [`5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ`](https://lora.algokit.io/testnet/transaction/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ), round 70587431, 0.05 TestNet USDC, settled through this endpoint on 2026-12-26 (PR [#45](https://github.com/egpivo/payg-agentic-rentals/pull/45), [evidence](../operations/evidence/e1/README.md)) |
| Where it runs | Locally (`npm run payg:up`, loopback only). It is not publicly hosted; the TestNet run used a provider on the owner's machine. |

## Problem

x402 lets an agent pay for one HTTP request. Much of what an agent needs is *rented* for a period, though: a device, a venue slot, a livestream slot, or a package of all of them. A payment alone leaves four questions open:

1. **Is it mine before I pay?** Only one renter can hold an exclusive resource, and a renter that loses the race must not be charged.
2. **What did I actually get?** A package depends on several providers. If one fails, the agent needs to know which part is affected. "Paid" does not mean "working".
3. **Did everything get given back?** When the job ends, every resource underneath has to be released, and any refund owed has to be recorded.
4. **Did I pay twice?** A crash in the middle of a payment must not lead to a second payment.

In the services we reviewed, this lifecycle is left to each provider's own application logic. We have not surveyed the whole market.

## Solution

PAYG turns a rental into one managed lifecycle that an agent drives through MCP tools (11 tools: 7 read, 4 lifecycle):

```
reserve ──► pay (x402, against the hold) ──► activate ──► use ──► release
   │                                                                ▲
   └──────────── hold expires, nothing paid ────────────────────────┘
```

- **Payment tied to activation.** The agent holds the resource first. It pays over x402 only against that hold, within the owner's spending policy, and the rental becomes ACTIVE only after the provider settles that exact payment. A second renter gets `OCCUPIED` before any payment is requested. The agent cannot create its own payment path: the owner's policy and `GuardedSigner` decide every payment.
- **Composable rentals (rentals of rentals).** A provider can sell a package that it builds by renting from other providers, including other packages. The demo *media campaign* rents an *event production* package plus an ads slot, and the event package rents a venue, AV and a livestream slot: 6 providers, 2 composite packages and 4 independent providers. Each layer holds, pays and releases on its own, over the ordinary provider protocol.
- **Lifecycle accountability.** Every step leaves a checkable state: held, paid, active, released, expired. The dashboard reads the same read model as the agent tools.
- **Failure-aware execution.** When PAYG cannot confirm something, it says *UNKNOWN*, *STALE* or *PARTIAL*, never *ACTIVE*. A crash after signing recovers the *same* payment bytes instead of signing again. A lost layer fails closed and records a refund obligation.
- **Verified release obligations.** Release travels down the whole tree. Each layer records a release obligation for every part it rented, and the obligation survives a provider outage or a restart until the release is confirmed with evidence.

## Three strongest differentiators

1. **Rentals of rentals, over the same protocol.** A package is just another provider. It acquires its parts by renting them, so a package can contain a package (tested to depth two; a third level and cycles are refused). Plain x402 marketplaces sell single calls; PAYG sells composed, time-bound access with per-layer holds, payments and releases.
2. **Payment is bound to a hold and to activation.** There is no payment without a reservation, no activation without a settled payment for that exact quote, and no second payment after a crash. Losing a race costs nothing. A policy denial produces zero signatures.
3. **The lifecycle is accountable to the end, including failures.** Unconfirmed state is never shown as active. Release obligations are persisted and completed after outages. Refunds owed are recorded (*REFUND_DUE*). The same flow ran once on Algorand TestNet with real TestNet USDC, verifiable on a public explorer.

## MOCK vs TestNet: what is real

**Only the TestNet evidence from PR [#45](https://github.com/egpivo/payg-agentic-rentals/pull/45) counts as a real blockchain transaction.** Everything else is MOCK settlement: a local x402 mock facilitator. Nothing is sent to a blockchain, every result carries `"mode": "MOCK"`, and payment evidence has `explorerUrl: null`. Words such as "paid", "signed" or "confirmed" in MOCK demos describe the simulated flow.

| What | Settlement | Status |
|---|---|---|
| Full lifecycle with the 6-provider recursive package, failure drills, outage → restore → release | MOCK | Verified locally by tests and recorded runs ([evidence-map.md](evidence-map.md)) |
| Real Claude Code and Codex sessions driving the lifecycle | MOCK payment, real LLM sessions | Recorded ([docs/demo/agent/](../demo/agent/README.md)) |
| Dashboard at payg.egpivo.dev (Cloudflare Workers, `payg-staging`) | MOCK | Deployed by the owner, behind Cloudflare Access; a MOCK demo renter seeds the rentals |
| **Single-provider rental on Algorand TestNet**: reserve → policy check → pay → activate → use → release, 2026-12-26 | **TestNet, real TestNet USDC** (0.05, ASA 10458941; fees sponsored by the facilitator) | **Verified once.** Tx [`5EZLVJU5…7LWQ`](https://lora.algokit.io/testnet/transaction/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ), round 70587431; [evidence](../operations/evidence/e1/README.md) |
| Bare x402 USDC transfers (Phase 0 spike) | TestNet | Two transfers, not part of a rental; the spike code is outside this repo ([phase0-results.md](../research/phase0-results.md)). Not counted as rental evidence. |
| Recursive packages, failure recovery, refunds on TestNet | — | **Not demonstrated** |
| MainNet | — | **Nothing has run on MainNet** |

TestNet USDC has no monetary value. The TestNet run was owner-operated with owner authorization (Gate E1). Keys stayed in encrypted keystores on the owner's machine, and the agent never held a key or passphrase.

## What we do not claim

- **Not production-ready.** This is a prototype. The local runtime binds to loopback. The staging dashboard is MOCK only and read only.
- **No real third-party providers.** The device, venue, AV, livestream and ads slot are simulated.
- **No real payments beyond the one TestNet rental.** There are no MainNet payments and no refund settlement: refunds are recorded as owed (*REFUND_DUE*), never paid.
- Agents cannot renew a rental. Package nesting is tested to depth two.
- The rental rules are ported to TypeScript from ideas in the author's earlier PAYG Solidity protocol. Those contracts are not part of this repository and are not deployed by it.
- Test counts are engineering evidence, not usage or adoption.

## The public dashboard

- URL: **https://payg.egpivo.dev**, a Cloudflare Worker `payg-staging` ([runbook](../operations/cf6w-workers-deploy.md), PRs [#56](https://github.com/egpivo/payg-agentic-rentals/pull/56) and [#57](https://github.com/egpivo/payg-agentic-rentals/pull/57)).
- What it shows: the PAYG console reading a **MOCK demo renter** (`DemoRenterDO`). On the first read it runs a fixed plan over the ordinary rental protocol: an unpaid hold that is cancelled (EXPIRED); a venue rental that is reserved, paid, activated, used and released (ENDED); and the 6-provider media campaign (rental of rentals), left ACTIVE for its 180 s rental period. After a few minutes everything shows *ended*, still with composition and payment evidence.
- What it is not: GET only, no remote MCP, no OAuth, no write route, no real payment. It cannot be used to rent anything.
- Status on 2026-12-27: `GET https://payg.egpivo.dev/` answers 302 to the Cloudflare Access login, so judges cannot open it yet. Whether to make it public is a separate owner decision.

## How it is built

- TypeScript monorepo on Node ≥ 22.13 (`node:sqlite`): `packages/rental-domain`, `apps/rental-server` (providers), `apps/composite-provider` (generic package provider), `apps/rental-mcp` (agent runtime, MCP server, dashboard), `apps/device-sim`, `apps/e2e`, `apps/cloudflare` (Workers port, MOCK only).
- Payments: x402 (`@x402/core`, `@x402/avm` exact scheme, USDC on Algorand), with a policy-checked `GuardedSigner` as the only payment path.
- One `payg-rentals` plugin for Claude Code and Codex ([install guide](../integrations/README.md)).

## Try it

```
npm ci && npm run payg:up
```

Then install the `payg-rentals` plugin in Claude Code or Codex and ask "What can I rent?". Regression: `npm run typecheck && npm run lint && npm run build && npm test && npm run demo:e2e`.

## Open questions for the owner

1. **Video and PR #37.** The submission draft (`docs/product/hackathon-submission.md`), the evidence index (`docs/demo/EVIDENCE.md`) and the video notes are in Draft PR #37, not on `main`. Should this package replace that draft, or should #37 merge first and link here? The YouTube link is still *TBD*.
2. **Dashboard visibility.** payg.egpivo.dev is behind Access. If it stays private, drop the URL from the form or add screenshots ([docs/demo/dashboard/](../demo/dashboard/)) instead.
3. **Repository visibility.** The repo is private; judges need it public (or need access) before submission.
4. **Demo-renter timing.** The staging campaign stays ACTIVE for 180 s after the first read and then shows *ended*. For a live judge visit, is a static "ended with evidence" view enough? (PR #57, open question 1.)
5. **DoraHacks fields.** The BUIDL form fields, the exact deadline (2026-12-31 18:29 UTC per the owner's reading) and the track choice are not independently verified ([requirements](../research/hackathon-requirements.md)).
