<p align="center"><img src="apps/cloudflare/src/staging/icons/icon-512.png" alt="PAYG logo" width="112"></p>

<h1 align="center">PAYG Agentic Rentals</h1>

<p align="center"><b>Renting is a lifecycle, not a payment.</b></p>

<p align="center">
<a href="https://www.youtube.com/watch?v=whQJi_HeD0A">Demo video (3:41)</a> ·
<a href="https://payg.egpivo.dev">Website</a> ·
<a href="https://payg.egpivo.dev/dashboard">Live dashboard (MOCK)</a> ·
<a href="docs/submission/evidence-map.md">Evidence</a> ·
<a href="docs/submission/README.md">Submission</a>
</p>

x402 lets AI agents pay for a request. Payment alone does not manage access, availability or giving the resource back. **PAYG extends agentic payments into a complete rental lifecycle: discover → reserve → pay → activate → use → release, including rentals composed of other rentals.** An agent drives it through MCP tools; providers hold, activate and release resources; every step leaves a state that can be checked.

![PAYG architecture: AI agent → PAYG MCP server (spending policy, GuardedSigner, payment journal) → x402 → composite providers → independent providers; read-only dashboard](docs/demo/web/architecture.png)

**Verified on Algorand TestNet:** one single-provider rental ran end to end through the PAYG MCP tools on 2026-12-26, paying 0.05 TestNet USDC over x402 with the fee sponsored by the facilitator: tx [`5EZLVJU5…7LWQ`](https://lora.algokit.io/testnet/transaction/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ), round 70587431 ([details](#verified-on-algorand-testnet)).

**What is real and what is simulated**

| | Settlement |
|---|---|
| The demo video's agent session: real Claude Code with the PAYG plugin, on a local PAYG runtime | MOCK |
| Recursive rentals (the 6-provider media campaign), failure and recovery, refunds | MOCK |
| Public dashboard at payg.egpivo.dev: read-only, built-in MOCK demo renter, not connected to any agent | MOCK |
| One single-provider rental, 2026-12-26 | **Algorand TestNet** (real TestNet USDC) |
| Phase 0: two bare x402 USDC transfers, not part of a rental | Algorand TestNet |
| MainNet | Nothing has run on MainNet |

This is a hackathon prototype, not a production service. See [Current limitations](#9-current-limitations).

## 1. What is PAYG?

**Renting is a lifecycle, not a payment.**

PAYG lets an AI agent rent a resource, pay for it, use it, and give it back. All of that is one managed lifecycle, even when the resource is a bundle made of other rentals.

An agent doesn't just pay for a service. It acquires access, manages the rental, and makes sure the resources are released when the job is done.

## 2. The problem: agents can pay, but who manages what they rent?

Paying for one request is solved. Many things an agent needs are *rented* for a period of time, though: a device, a venue slot, a livestream slot, or a package of all of them. Renting raises questions a payment alone does not answer:

- **Is it mine before I pay?** Only one renter can hold an exclusive resource. An agent that loses the race must not be charged.
- **What did I actually get?** A package may rely on several providers. If one of them fails, the agent needs to know exactly which part is affected.
- **Did I give it back?** When the job ends, or the agent stops, every underlying resource has to be released, and any refund owed has to be tracked.
- **Did I pay twice?** A crash in the middle of a payment must not lead to a second payment.

x402 covers paying for a single request. In the services we looked at, holding, releasing and refunding a rental is left to each provider's own application logic. We have not surveyed the whole market.

## 3. How PAYG works

```
reserve ──► pay ──► activate ──► use ──► release
   │                                       ▲
   └──── hold expires, nothing paid ───────┘
```

- **Reservation-bound payments.** An agent first holds the resource. It pays only against that hold, and only within an owner-set spending policy. A second agent is told "occupied" before any payment is requested.
- **Recursive rentals.** A provider can sell a package that it builds by renting from other providers, including other packages. The demo package *media campaign* rents an *event production* package, and the event package rents a venue, AV and a livestream slot. The campaign also rents an ads slot directly: 6 providers in total, 2 packages and 4 independent providers. Each layer holds, pays and releases on its own. If a layer owes the customer a refund, it records that obligation; it does not pay it (see [limitations](#9-current-limitations)).
- **Verifiable lifecycle.** Every step leaves a state you can check: held, paid, active, released or expired. When PAYG cannot confirm something, it reports it as unconfirmed rather than as working: *UNKNOWN*, *STALE* or *PARTIAL*, never *ACTIVE*.

## 4. Demo

**Video (3:41):** https://www.youtube.com/watch?v=whQJi_HeD0A. A problem statement and the architecture, then the owner operating real Claude Code with the `payg-rentals` plugin against a local PAYG runtime (MOCK settlement), with the local dashboard beside it: rent the media campaign, start the livestream, a livestream provider outage (UNKNOWN / PARTIAL) and its recovery, release of the whole tree. It ends with the one TestNet rental on a public explorer. Narration is an AI-generated voice; waiting time is sped up; agent and dashboard output are not edited. How it was recorded and edited, with the take log: [docs/demo/video/](docs/demo/video/README.md).

[Race Update 01 — Why AI Agents Need Resource Rentals (1:50, Superteam VN Winter Challenge)](https://youtu.be/H5p2Bp3wejw) · [X post](https://x.com/egpivo/status/2138964820548624659)

The scripted and recorded runs referenced below (transcripts, JSON run records, screenshots) were made separately, before the final video, and are listed as their own evidence.

| Step | You ask | What happens | What you see |
|---|---|---|---|
| 1 | "What can I rent?" | The agent lists the catalog | Prices marked *(MOCK)* |
| 2 | "Rent the media campaign and activate it." | Reserve → policy check → pay → activate. Every layer of the package acquires its parts. | "6 providers: 2 composite packages and 4 independent providers. 4 of 4 resources active. Paid 0.2 (MOCK, confirmed)." |
| 3 | "Start the livestream." | The agent uses the exact operation the package offers | The stream starts |
| 4 | A provider goes offline. "What's my status?" | PAYG reads every layer | Livestream **STALE / UNKNOWN**, package **PARTIAL**. It is not reported as active. |
| 5 | The provider comes back. "Check again." | PAYG reads every layer again | Every layer **LIVE**, **COMPLETE** and **ACTIVE** |
| 6 | "Release everything." | Release travels down the whole tree | Every layer **ENDED**, all release obligations **done** |

This exact order (outage, then restore, then release on the same rental) is what the final video shows, and it was also verified by a scripted run with real local provider processes: [t012-outage-restore-release-run.json](docs/demo/agent/t012-outage-restore-release-run.json). In the recorded agent sessions the order differs: release (turn 4) comes before the outage (turn 5, on a new rental). PAYG does not claim to release a provider that is offline. In this demo the release happens only after the provider is back.

The dashboard shows the same state the agent sees:

![Rental Operations Console: the recursive rental tree while active](docs/demo/dashboard/2-rental-explorer.png)

Try it yourself (about 2 minutes to set up, local only):

```
npm ci && npm run payg:up
```

Then install the `payg-rentals` plugin in Claude Code or Codex ([guide](docs/integrations/README.md)) and ask "What can I rent?".

## 5. Evidence and verification

Each claim below is backed by a test or a recorded run that you can re-run yourself. Full index: [docs/demo/EVIDENCE.md](docs/demo/EVIDENCE.md). Everything except the TestNet section is **MOCK settlement**.

| Claim | How to check | Recorded result |
|---|---|---|
| Full rental lifecycle through the agent interface, including three failure drills (the refund drill ends with the refund *recorded as owed*, not paid) | `npm run demo:e2e` | [docs/demo/d2-run-1.json](docs/demo/d2-run-1.json) (×3) |
| A crash right after signing recovers the *same* payment; there is no second payment | `npm run demo:e2e`, drill B; `apps/rental-mcp/test/payments-restart.test.ts` | d2-run files |
| Unconfirmed parts are never shown as active | `npm run demo:visibility` | [p1a-visibility-run.json](docs/demo/p1a-visibility-run.json) |
| A provider outage shows as PARTIAL; after the provider is restored, the same rental releases cleanly at every layer | scripted run against real local provider processes (Task 012) | [t012-outage-restore-release-run.json](docs/demo/agent/t012-outage-restore-release-run.json) |
| Holds nest across layers and expire with nothing paid | `npm run demo:holds` (about 2 min) | [p1c-holds-run.json](docs/demo/agent/p1c-holds-run.json) |
| A payment denied by policy produces 0 signatures | `apps/e2e/test/p1c-integration.test.ts`, gate C5 | — |
| Real Claude Code and Codex sessions, checked against the dashboard on every turn | `PAYG_RECORD_REAL_AGENTS=1 npm run demo:agent` (sends prompts to Anthropic/OpenAI) | [docs/demo/agent/](docs/demo/agent/README.md) |
| The dashboard shows the same state as the agent | `npm run demo:dashboard` | [docs/demo/dashboard/](docs/demo/dashboard/) |

### Verified on Algorand TestNet

| x402 endpoint | |
|---|---|
| Endpoint | `POST /rentals/:rentalId/activate` on each provider ([`apps/rental-server/src/app.ts:75`](apps/rental-server/src/app.ts)), run locally with `npm run payg:up` |
| Without payment | HTTP 402 with a `PAYMENT-REQUIRED` header for the exact quote |
| With payment | `PAYMENT-SIGNATURE` is settled through the x402 facilitator ([`apps/rental-server/src/payments.ts`](apps/rental-server/src/payments.ts)); the rental becomes ACTIVE |
| TestNet tx id | [`5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ`](https://lora.algokit.io/testnet/transaction/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ) (0.05 TestNet USDC, one single-provider rental, 2026-12-26) |


On 2026-12-26 one real rental ran end to end on Algorand TestNet through the PAYG MCP tools: reserve → policy check → pay → activate → use → release. Anyone can check it on a public explorer.

| What | Value |
|---|---|
| Rental | `rnt_eb7f1b4c-69fb-4f01-8931-d385b02ba76d`, one provider, state HELD → ACTIVE → ENDED |
| Payment | 0.05 TestNet USDC (ASA 10458941), payer `JJKA…XEXUA` → provider `YB4J…BIRQ`: [`5EZLVJU5…7LWQ`](https://lora.algokit.io/testnet/transaction/5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ), round 70587431 |
| Fees | Paid by the facilitator's fee payer (sponsored); the payer's fee is 0 |
| USDC opt-ins | [payer](https://lora.algokit.io/testnet/transaction/V2U5RUPE3MVCXPH6CE34XTGNZIN5S3NO3NNCPYFKEKBNKRZ7UZHA), [provider](https://lora.algokit.io/testnet/transaction/BGL2QFZLSMGP7IXMS7OHP7PWGF4EQRCDIGWA2SJNKGL4ENO4Q7PQ) |
| PAYG settlement label | `testnet` (chain presence confirmed by the indexer) |

Raw indexer responses with SHA-256 hashes, the MCP run log and the re-read after the indexer fix: [docs/operations/evidence/e1/README.md](docs/operations/evidence/e1/README.md). Keys stayed in encrypted keystores on the owner's machine; the agent never held a key or passphrase.

**MOCK, TestNet and MainNet:**

| | Status |
|---|---|
| Local full rental lifecycle, MOCK settlement | **Verified** (above) |
| Bare USDC payment over x402 on Algorand TestNet | Two transfers in the Phase 0 spike. The spike code is outside this repo and the transfers were not part of a rental: [phase0-results.md](docs/research/phase0-results.md) |
| Single-provider rental lifecycle on TestNet (reserve → pay → activate → use → release) | **Verified once**, 2026-12-26: [evidence](docs/operations/evidence/e1/README.md) |
| Recursive packages, failure recovery and refunds on TestNet | **Not demonstrated.** MOCK only. |
| MainNet | **Nothing has run on MainNet** |

In MOCK mode every result carries `"mode": "MOCK"`, and payment evidence has `explorerUrl: null`. Words such as "signed" or "confirmed" in the demos describe the simulated flow, not a blockchain.

## 6. Architecture

```
Claude Code / Codex
      │  MCP (11 tools: 7 read, 4 lifecycle)
      ▼
PAYG agent runtime ── spending policy + GuardedSigner (the only payment path)
      │  HTTP + x402 (402 → signed payment → facilitator*)
      ▼
Composite provider ──► composite provider ──► independent providers
      │
Dashboard (read-only, same read model as the agent tools)

* local mock facilitator for the demos; the Algorand TestNet path has run once for a single-provider rental (GoPlausible facilitator, sponsored fees)
```

Details: [system architecture](docs/architecture/system-architecture.md) · [agent ↔ provider and tools](docs/architecture/agent-provider-interaction.md) · [domain model](docs/architecture/rental-domain-model.md) · [payment authorization](docs/architecture/payment-authorization.md) · [decisions](docs/decisions/product-architecture-decisions.md)

## 7. Claude Code and Codex

One `payg-rentals` plugin works in both clients. They share one guide that tells the agent how to explain states, and one local launcher. Run `npm run payg:up` to create private MOCK profiles: `demo` (full lifecycle) and `readonly`. The agent can request and inspect rentals, but it cannot create its own payment path. The owner's policy and `GuardedSigner` decide every payment. Install guide: [docs/integrations/README.md](docs/integrations/README.md).

## 8. Technical implementation

- TypeScript monorepo on Node ≥ 22.13 (built-in `node:sqlite`). Packages: `packages/rental-domain`, `apps/rental-server`, `apps/composite-provider`, `apps/rental-mcp` (agent runtime, MCP server, dashboard), `apps/device-sim`, `apps/e2e`.
- Payments use x402 (`@x402/core`, `@x402/avm` exact scheme, USDC on Algorand).
- The rental rules (exclusive holds, access windows, splitting a package across providers) are **ported to TypeScript** from ideas in the author's earlier PAYG Solidity protocol (`RentalBase`, `AccessLib`, `SplitLib`). **Those Solidity contracts are not part of this repository and are not deployed by it.** See [original PAYG architecture](docs/research/original-payg-architecture.md).
- Build and test:
  ```
  npm ci
  npm run typecheck && npm run lint && npm run build && npm test
  ```
  CI runs the same commands plus `npm audit` and `git diff --check`.
- Running individual services, environment variables and runtime limitations: [docs/development/local-runtime.md](docs/development/local-runtime.md).

## 9. Current limitations

- **Settlement in the demos is simulated.** One single-provider rental has run on TestNet with owner authorization (see [Verified on Algorand TestNet](#verified-on-algorand-testnet)). Recursive packages, failure recovery and refunds have run only in MOCK. Nothing has run on MainNet. The only deployment is the read-only MOCK dashboard at payg.egpivo.dev. Live mode is refused without the Gate E1 acknowledgement (`LIVE_MODE_NOT_AUTHORIZED`).
- **Providers are simulated:** a simulated device, venue, AV, livestream and ads slot. No real third-party provider is connected.
- **Refunds are recorded, not paid, in the MOCK runtime.** When a package fails after the customer has paid, PAYG records a refund obligation (*REFUND_DUE*). Refund settlement is not implemented in the MOCK runtime: the running package uses a manual refund backend that never submits a refund. So no refund is ever *submitted* or *confirmed with evidence* in the demos. Those two states exist in the data model, and only tests with a mock refund backend reach them (`apps/composite-provider/test/refund-evidence-011.test.ts`).
- **Only some rental types are demonstrated.** The demos rent exclusive, time-bound slots (a simulated device, venue, AV, livestream and ads slot) and a package built from them. The other PAYG rental models (space, digital access, subscription) are possible application areas. They are not implemented as distinct models.
- **Renewal is not available to agents.** The provider API has a renewal endpoint, but there is no agent tool for it, and packages do not support renewal.
- The agent runtime and providers run on one machine, bound to loopback. The public site is a separate read-only MOCK deployment on Cloudflare Workers.
- Package nesting has been tested to depth two.
- The recorded agent sessions contain two minor wording slips; they are annotated in [docs/demo/agent/README.md](docs/demo/agent/README.md).

## 10. Roadmap

- **Done (MOCK):** the rental lifecycle, recursive packages, payment authorization and crash recovery, agent tools, dashboard, Claude Code and Codex plugin. See the [implementation roadmap](docs/product/implementation-roadmap.md).
- **Done (presentation):** demo video, landing page and public read-only dashboard at payg.egpivo.dev, submission package ([docs/submission/](docs/submission/README.md)).
- **Done (TestNet, once):** one single-provider rental with real TestNet USDC and sponsored fees.
- **Next:** recursive packages on TestNet, real providers, refund settlement. Each further TestNet run needs separate owner authorization.

Assessment behind this README: [Task 012 positioning assessment](docs/product/task-012-positioning-assessment.md). Hackathon context: [requirements](docs/research/hackathon-requirements.md). Research history: `docs/research/`, `logs/development/`.

## License

[MIT](LICENSE)
