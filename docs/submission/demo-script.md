# Three-minute demo script

Narration, screen action and the evidence behind each line. **Scenes 1–7 are MOCK settlement: nothing is sent to a blockchain.** Scene 8 is the one real Algorand TestNet rental (PR [#45](https://github.com/egpivo/payg-agentic-rentals/pull/45)). It is shown as a recorded artifact on a public explorer and is never mixed into the MOCK scenes.

This follows the order verified in [demo-storyboard.md](../demo/demo-storyboard.md): outage, then restore, then release, on one rental. Every agent answer below has a recorded counterpart. The submission video already cut by the owner (Draft PR [#37](https://github.com/egpivo/payg-agentic-rentals/pull/37), `docs/demo/video/README.md`) uses the same story **without** the outage scene. Use this script if the video is re-cut, for a live demo, or as the voice-over text.

## Recording environment (Task 016)

**One runtime for everything.** Claude Code (through the `payg-rentals` plugin) and the dashboard must read the same `payg:up` runtime, so both show the same rental.

| Option | Agent | Dashboard | Notes |
|---|---|---|---|
| **Mac (default)** | Claude Code on the Mac | `http://127.0.0.1:8790` on the Mac | What the owner's hands-on take already used. Nothing extra to set up. |
| Orca | Claude Code in an Orca terminal, in the same container as `payg:up` | the container's `127.0.0.1:8790`, forwarded to the Mac browser over SSH | Verified in the Stage 4 rehearsal before use; if the forward is not ready, use the Mac option. |

The public site `payg.egpivo.dev` is **never** used for scenes B to E: it shows its own built-in demo data, not the agent's rental.

**Labels on screen.** The dashboard header shows **LOCAL DEMO** (amber) when it is opened on `127.0.0.1` or `localhost`, and **PUBLIC DEMO** on `payg.egpivo.dev`. Next to it the mode pill and the banner say **MOCK settlement**. Together, a local recording reads *LOCAL DEMO · MOCK settlement*. Scene F switches to the public site, whose header reads *PUBLIC DEMO*, so a viewer never mistakes the local runtime for the public deployment.

## Setup (before recording, not shown)

- `npm ci && npm run payg:up`: starts the local MOCK topology (mock facilitator, 4 simulated independent providers, 2 composite packages) and prints the dashboard URL.
- Install the `payg-rentals` plugin in Claude Code ([guide](../integrations/README.md)).
- Layout: agent on the left, dashboard on the right. **The LOCAL DEMO pill and the MOCK banner stay visible throughout.**
- Holds in `payg:up` mode: primitives 300 s, event package 260 s, campaign 120 s. Reserve and activate in one prompt.
- Have a second terminal ready to stop and restart the livestream provider.
- Before "Release everything": the dashboard must show the livestream LIVE again and both packages COMPLETE. Never release while a provider is down.
- Do not type secrets or real user data: prompts go to Anthropic.

## Scenes (Task 016 final cut, about 3:00)

| Time | Scene | Screen | Script rows below |
|---|---|---|---|
| 0:00–0:15 | A. Product introduction | `https://payg.egpivo.dev/` landing page: What, How, Proof, disclosure | replaces the title card |
| 0:15–1:15 | B. Real Claude Code session | Claude Code and the LOCAL DEMO dashboard | 0:15–1:30 rows |
| 1:15–1:45 | C. Live dashboard | same rental: six-node tree, LIVE, payment evidence, providers, release obligations | dashboard tabs |
| 1:45–2:20 | D. Failure and recovery | stop the livestream provider, then restart the same process | 1:30–2:10 rows |
| 2:20–2:45 | E. Release and verification | agent releases; every node ENDED, obligations done, one payment only | 2:10–2:30 row |
| 2:45–3:00 | F. Technical evidence | `payg.egpivo.dev/evidence` (evidence map) and the repository; MOCK vs TestNet rental vs Phase 0 | 2:42–2:57 row |

## Script (detailed rows; timing from the earlier cut)

| Time | Narration (voice-over) | On screen | Backed by |
|---|---|---|---|
| 0:00–0:15 | "Agents can already pay per request with x402. But much of what an agent needs is *rented*: a venue, a stream slot, a whole campaign. Renting is a lifecycle, not a payment." | Title card: *PAYG Agentic Rentals. MOCK demo; one real TestNet rental at the end.* | — |
| 0:15–0:35 | "The agent asks what it can rent. Prices and conditions come from the providers and are marked MOCK." | Prompt: **"What can I rent?"** → `list_resources`, `get_resource`; catalog with *(MOCK)* prices | Recorded: [agent/README.md](../demo/agent/README.md) turn 1 |
| 0:35–1:10 | "It rents the media campaign. That's a rental of rentals: the campaign rents an event package and an ads slot, and the event package rents a venue, AV and a livestream. The agent reserves first, the owner's policy approves, and only then does it pay over x402. Activation happens only after that exact payment settles. Six providers, two packages, each layer paying its own suppliers." | Prompt: **"Rent the media campaign and activate it."** → `reserve_resource`, `activate_rental`, `get_composition`. Dashboard tree HELD → ACTIVE; badge *6 providers · 2 composite · 4 independent*; "Paid 0.2 (MOCK, confirmed)" | `apps/composite-provider/test/gate-c4.test.ts` (1–5); `apps/rental-server/test/payments.test.ts` ("successful activation: verify → claim → settle → ACTIVE"); [d2-run-1.json](../demo/d2-run-1.json) |
| 1:10–1:30 | "It uses exactly what it rented: it starts the livestream through the package." | Prompt: **"Start the livestream."** → `operate_device("event/livestream/start_stream")` | Recorded turn 3; [t012 run](../demo/agent/t012-outage-restore-release-run.json) step 2 |
| 1:30–1:55 | "Now a provider goes down. PAYG doesn't pretend. The livestream is UNKNOWN and stale, and both packages are PARTIAL. It is never shown as active." | Second terminal: stop the livestream provider. Prompt: **"What's my status?"** → `get_composition`. Node turns amber; *PARTIAL* badge | `apps/e2e/test/p1a-visibility.test.ts` (V2); [p1a-visibility-run.json](../demo/p1a-visibility-run.json); [dashboard/6-outage-partial.png](../demo/dashboard/6-outage-partial.png) |
| 1:55–2:10 | "The provider comes back. PAYG observes the recovery instead of assuming it: every layer is live and active again." | Restart the provider. Prompt: **"Check again."** Tree back to green | [t012 run](../demo/agent/t012-outage-restore-release-run.json) steps 5–6; [dashboard/7-recovered.png](../demo/dashboard/7-recovered.png) |
| 2:10–2:30 | "Release travels down the whole tree. Every layer ends, and every release obligation is marked done, with evidence. If a provider were offline, the obligation would stay open until it came back." | Prompt: **"Release everything."** → `release_rental`. Tree → ENDED; obligations *done* | `apps/composite-provider/test/gate-c3.test.ts` ("provider down during release → obligation persisted, completed after it comes back"); [t012 run](../demo/agent/t012-outage-restore-release-run.json) steps 7–8; [dashboard/9-after-release.png](../demo/dashboard/9-after-release.png) |
| 2:30–2:42 | "Under the hood: a crash right after signing recovers the same payment, never a second one. A policy denial means zero signatures. A loser of the race pays nothing." | Static card with three lines and their test names | `npm run demo:e2e` drill B; `apps/rental-mcp/test/payments-restart.test.ts`; `apps/e2e/test/p1c-integration.test.ts` (C5); `apps/rental-server/test/concurrency.test.ts` (1) |
| 2:42–2:57 | "Everything so far was MOCK settlement. Separately, one real single-provider rental ran on Algorand TestNet through the same PAYG tools: reserve, pay, activate, use, release. 0.05 TestNet USDC, fee sponsored by the facilitator. Recursive packages on TestNet are not demonstrated yet." | Card **"Real: Algorand TestNet"**, then the Lora explorer page for tx `5EZLVJU5…7LWQ` (round 70587431) | [operations/evidence/e1/README.md](../operations/evidence/e1/README.md); PR #45 |
| 2:57–3:00 | "PAYG: agents rent, pay on activation, and give everything back." | Closing card: repo URL; *MOCK demo, one TestNet rental, prototype*; AI-voice notice if an AI voice is used | — |

## Rules for recording and narration

- Never call MOCK payments "on-chain", "real" or "settled on Algorand". Say "paid (MOCK)".
- Never show a release while a provider is offline. PAYG cannot confirm such a release, and this demo does not claim it.
- Do not show or mention renewal (no agent tool exists), refund payment (refunds are only recorded as owed), real devices or third-party providers, or MainNet.
- Keep the TestNet scene visually separate (its own card) and say "single-provider".
- If an AI voice is used, say so on the closing card (the PR #37 cut uses MiniMax and says so).
- After recording: stop `payg:up` with Ctrl-C and check that no PAYG processes remain.
