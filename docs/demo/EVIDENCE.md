# Evidence index

Each product claim, with how to reproduce it and the recorded artifact. **All rental evidence is MOCK settlement unless the row says TestNet**: MOCK payments are simulated by a local mock facilitator, and nothing is sent to a blockchain. Commands assume `npm ci` has been run in a clone of this repository. Node ≥ 22.13 is required.

## The video

| What | Where |
|---|---|
| Final demo video (3:41): owner-operated Claude Code with the PAYG plugin on a local runtime, local dashboard, outage and recovery, release; MOCK settlement; ends with the one TestNet rental | https://www.youtube.com/watch?v=whQJi_HeD0A |
| How it was recorded and edited, take log, captions | [video/README.md](video/README.md), [video/payg-final-captions.en.srt](video/payg-final-captions.en.srt) |
| Earlier automated recording (Take 5, not the final video): machine-checked run record and edit list | [video/payg-demo-run.json](video/payg-demo-run.json), [video/payg-demo-edits.json](video/payg-demo-edits.json) |

The final video was reviewed frame by frame, not machine-checked. The JSON run records belong to the earlier runs that produced them.

## Claims

| Claim | Reproduce | Test | Recorded artifact | Category |
|---|---|---|---|---|
| An agent rents, uses and releases a 6-provider package through one interface | `npm run demo:e2e` | `apps/e2e/test/d2-e2e.test.ts` | [d2-run-1.json](d2-run-1.json) (×3); Take 5 [video/payg-demo-run.json](video/payg-demo-run.json); final video | MOCK |
| Payment happens only against a held reservation, within the owner's policy | `npm test` | `apps/rental-mcp/test/payments.test.ts`; `apps/e2e/test/p1c-integration.test.ts` (C5: policy denial → 0 signatures) | — | MOCK |
| A second renter is refused before any payment (`OCCUPIED`) | `npm test` | `apps/rental-server/test/concurrency.test.ts` | — | MOCK |
| A crash right after signing recovers the *same* payment; there is no second payment | `npm run demo:e2e` (drill B) | `apps/rental-mcp/test/payments-restart.test.ts` | d2-run files | MOCK |
| A provider outage shows as UNKNOWN / PARTIAL, never as ACTIVE | `npm run demo:visibility` | `apps/e2e/test/p1a-visibility.test.ts` (V2) | [p1a-visibility-run.json](p1a-visibility-run.json) | MOCK |
| Outage → restore → release on one rental: every layer ENDED, every release obligation done | scripted check (Task 012); shown in the final video | — | [agent/t012-outage-restore-release-run.json](agent/t012-outage-restore-release-run.json); Take 5 [video/payg-demo-run.json](video/payg-demo-run.json) | MOCK |
| Holds nest across layers and expire with nothing paid | `npm run demo:holds` (about 2 min) | `apps/e2e/test/p1c-integration.test.ts` | [agent/p1c-holds-run.json](agent/p1c-holds-run.json) | MOCK |
| Claude Code and Codex drive the same lifecycle and see the same state as the dashboard | `PAYG_RECORD_REAL_AGENTS=1 npm run demo:agent` | `apps/e2e/test/p1c-integration.test.ts` (C1–C6a) | [agent/README.md](agent/README.md) | Real LLM sessions, MOCK payment |
| The dashboard is read-only and shows the agent's state | `npm run demo:dashboard` | `apps/e2e/test/p1b-dashboard.test.ts` | [dashboard/](dashboard/) | MOCK |
| x402 USDC payment on Algorand TestNet | — (Phase 0 spike; the code is outside this repo) | — | [../research/phase0-results.md](../research/phase0-results.md): 2 transfers | **TestNet, bare transfer, not a rental** |
| Single-provider rental lifecycle with x402 USDC payment on Algorand TestNet | — (owner-operated, Gate E1; keys never in the agent) | — | [../operations/evidence/e1/README.md](../operations/evidence/e1/README.md): tx `5EZLVJU5…7LWQ` (explorer link in the evidence README) | **TestNet, real rental, 2026-12-26** |

## Payment and lifecycle states, as used in the evidence

| Word | Meaning here |
|---|---|
| signed / submitted / confirmed | Steps of the agent's payment journal. In MOCK mode they are simulated (`evidenceSource: "mock"`, `explorerUrl: null`). |
| activated | The rental is ACTIVE at the provider |
| released | The rental is ENDED by release (or EXPIRED). Release obligations are `done` with evidence recorded. |
| unknown | The current state cannot be read (for example, a provider is offline) |
| partial | At least one part of a package is not confirmed |
| refund | Recorded as owed (REFUND_DUE) only. **Refund settlement is not implemented in the MOCK runtime.** |

## Not claimed
- One single-provider rental has been settled on TestNet (row above). Recursive packages, failure recovery and refunds are MOCK only. Nothing has run on MainNet. The only deployment is the read-only MOCK dashboard at payg.egpivo.dev.
- Agents cannot renew a rental.
- Refunds are not settled.
- No real third-party providers are connected.
- Test counts are engineering evidence only, not usage or adoption.
