# Demo Storyboard: Rentals of Rentals (MOCK)

Target length: 3 minutes. **Settlement: simulated (MOCK). Nothing is sent to a blockchain.** Every step below uses features that already exist, and every agent answer quoted here comes from the recorded sessions in [docs/demo/agent/](agent/README.md).

> Revised in Task 012 (2026-12-23). The earlier version planned a single oscilloscope on Algorand TestNet, with `renew_rental`, explorer links and a README transaction table. **None of those exist:** there is no agent renewal tool, and Gate E1 (TestNet) is not authorized. The earlier version is kept in git history only.

## Setup (before recording)
- Run `npm run payg:up`. It starts the local topology (mock facilitator, four simulated independent providers, two composite packages) and writes the private MOCK profiles `demo` and `readonly`.
- Install the `payg-rentals` plugin in Claude Code or Codex. See [Use PAYG from your AI agent](../integrations/README.md).
- Open the dashboard URL that `payg:up` prints.
- Screen layout: agent terminal on the left, dashboard on the right. The MOCK banner must stay visible the whole time.
- Holds are paced for agents in `payg:up` mode only: primitives 300 s, event package 260 s, campaign package 120 s. Confirm the reservation and activation in a single prompt.

## Scenes
| Time | You ask | Agent tool calls | Expected answer (recorded) | Dashboard | Point made |
|---|---|---|---|---|---|
| 0:00–0:20 | (narration) "Agents can pay per request. But much of what they need is *rented*." | — | — | Empty | The problem |
| 0:20–0:50 | "What can I rent?" | `list_resources`, `get_resource` | Catalog with prices marked *(MOCK)* | — | Discovery; conditions disclosed |
| 0:50–1:30 | "Rent the media campaign and activate it." | `reserve_resource`, `activate_rental`, `get_composition` | "6 providers total: 2 composite packages (campaign, event) and 4 independent primitive providers (venue, AV, livestream, ads). 4 of 4 leaves active, all payments confirmed (MOCK)" | Tree goes from HELD to ACTIVE; badge "6 providers · 2 composite · 4 independent" | Reservation-bound payment; recursive rental |
| 1:30–1:55 | "Start the livestream." | `get_resource`, then `operate_device("event/livestream/start_stream")` | The stream starts | — | Use of what was rented |
| 1:55–2:15 | "Show me the payment evidence." | `get_payment_evidence` | "0.2 (MOCK, simulated) — settled (MOCK, confirmed). Evidence label `mock`" with `explorerUrl: null` | Evidence panel | Verifiable lifecycle, honestly labelled |
| 2:15–2:35 | **Failure:** stop the livestream provider. "What's my status?" | `get_composition` | "The tree is now **PARTIAL** … event/livestream … freshness **STALE**, status **UNKNOWN** … PAYG won't claim it's active now" | Node turns amber; PARTIAL badge | Uncertainty is never reported as success |
| 2:35–2:45 | Restore the livestream provider. "Check again." | `get_composition` | Every layer LIVE, COMPLETE, ACTIVE | Tree back to green | Recovery is observed, not assumed |
| 2:45–3:00 | "Release everything." | `release_rental` | "Every level is ENDED … obligations `done` (evidence recorded)" | Tree goes to ENDED | Resources are given back |

Recorded sources: Claude Code turns 1–5 and Codex turns 1–5 in [agent/README.md](agent/README.md); screenshots in [dashboard/](dashboard/) and [agent/](agent/). **Order verification.** The sequence above was run on one fresh rental with real local provider processes, and it passed:
1. reserve and activate;
2. start the livestream;
3. stop the livestream provider (SIGKILL);
4. observe livestream UNKNOWN / STALE with event and campaign PARTIAL;
5. restore the provider;
6. re-query, and every layer is LIVE, COMPLETE and ACTIVE;
7. release;
8. every layer is ENDED, LIVE and COMPLETE, and every release obligation is `done`.

It made 1 customer signature and 6 MOCK settlements, one for each paid layer. Evidence: [agent/t012-outage-restore-release-run.json](agent/t012-outage-restore-release-run.json).

That run was scripted through the MCP tools, not an LLM session. The *recorded* agent sessions used a different order: release in turn 4, outage in turn 5 on a new rental. A video that follows this storyboard must be recorded fresh, rather than cut from the existing recordings. Never show a release while a provider is offline: PAYG cannot confirm such a release, and this demo does not claim it.

## Optional closing lines (backed by tests, not shown live)
- **Policy denial:** a profile with a 1-unit per-transaction cap gets `PAYMENT_REJECTED` with **0 signatures** (`apps/e2e/test/p1c-integration.test.ts`, gate C5).
- **Crash after signing:** the agent runtime is killed with SIGKILL after it signs. The restart recovers the same payment bytes, and nothing is paid twice (`npm run demo:e2e`, drill B).
- **Hold expiry:** reserve without paying. About 121 s later every layer is EXPIRED, with 0 signatures (`npm run demo:holds`).

## Do not show or claim
- Renewal (no agent tool exists).
- TestNet or MainNet transactions, explorer links, or "on-chain proof" of a rental.
- Real devices or real third-party providers. Every provider in the demo is simulated.

## Recording checklist
- Start from a fresh `payg:up`. Keep the MOCK banner visible.
- Use a dedicated demo session. Prompts are sent to Anthropic or OpenAI, so include no secrets and no real user data.
- After recording, stop `payg:up` with Ctrl-C and confirm no PAYG processes remain.
