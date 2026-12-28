# Task 016: final hackathon demo (implementation plan)

Status: **owner approved Stage 3 (2026-12-28)** with one amendment: the recording environment and on-screen labels below. Not authorized: public deployment, DNS changes, Remote MCP, payment core changes, TestNet or MainNet.

## Key constraints found in the audit

1. **The public dashboard and the agent cannot show the same rental.** `payg.egpivo.dev` serves the Worker's built-in MOCK demo renter (`DemoRenterDO`). The Claude Code plugin talks to the local runtime started by `npm run payg:up`, whose dashboard is `http://127.0.0.1:8790`. Scenes B to E therefore record the **local** dashboard. The public site is used only for Scene A (product entry). Connecting the public site to the local runtime would require a tunnel that exposes the runtime; not proposed.
2. **Three kinds of settlement evidence must stay distinct everywhere:**
   - the six-node recursive rental in the video: **MOCK**;
   - one single-provider rental on Algorand TestNet (Gate E1, 2026-12-26, tx `5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ`): **TestNet**;
   - two Phase 0 bare x402 USDC transfers: **TestNet, not a rental**.

## Recording environment and labels (owner amendment)

- Claude Code and the dashboard read **the same `payg:up` runtime**. Default: both on the Mac. Alternative: Claude Code in an Orca terminal in the same container, dashboard forwarded over SSH; used only if the Stage 4 rehearsal verifies it.
- The dashboard header shows **LOCAL DEMO** on `127.0.0.1`/`localhost` and **PUBLIC DEMO** on `payg.egpivo.dev`, beside the MOCK mode pill and banner (*LOCAL DEMO · MOCK settlement*).
- The video ends on the public site (landing page and evidence), so viewers see both the real agent session and the public product entry, and never mistake one for the other.

## Landing page structure (owner amendment)

Three layers, no chat interface, no payment animation:
- **What:** agents rent and manage resources, not just requests.
- **How:** Discover → Reserve → Pay → Activate → Use → Release.
- **Proof:** demo, dashboard, evidence; plus the MOCK / TestNet disclosure (Phase 0 stays in the evidence map, not on the landing page).

## Reused as is

- Claude Code plugin and skill: `integrations/payg-rentals/`.
- Prompts and order for scenes B, D and E: `docs/submission/demo-script.md` (outage, restore, release on one rental, each with a recorded counterpart).
- Failure and recovery evidence: `apps/e2e/test/p1a-visibility.test.ts`, `apps/composite-provider/test/gate-c3.test.ts`, `docs/demo/agent/t012-outage-restore-release-run.json`, dashboard screenshots 6, 7 and 9.
- Evidence index: `docs/submission/evidence-map.md`, `docs/demo/EVIDENCE.md`.
- Public Worker: GET only, MOCK only, rate limited, `/mcp` 404.

The previous submission video is **not** reused as the final cut: it has no product introduction and no outage scene.

## Proposed changes (after approval)

### Web (`apps/cloudflare/` only)

| Route | Today | Proposed |
|---|---|---|
| `/` | dashboard | new product landing page (`landing.html`) |
| `/dashboard` | 404 | existing dashboard, unchanged |
| `/index.html` | dashboard | unchanged (old links keep working) |
| `/evidence` | 404 | 302 to `docs/submission/evidence-map.md` on GitHub |
| `/api/*`, `/healthz` | read-only API | unchanged |
| everything else | 404 | unchanged (`/mcp`, OAuth paths stay 404) |

Landing page content:
- Hero: "Renting is a lifecycle, not a payment."
- Subtitle: "PAYG lets AI agents reserve resources, authorize payment, activate services, use them, and release everything when they're done."
- Three actions: Watch the demo (YouTube link, once uploaded), Explore the live dashboard (`/dashboard`), Inspect the technical evidence (`/evidence`).
- One plain disclosure line: the dashboard is MOCK settlement; one single-provider rental ran on TestNet; no MainNet.
- Static HTML and CSS only, no scripts needed, no metrics, no animation. Same security headers.

Tests (extend `cf6w-staging` tests): `/`, `/dashboard`, `/index.html` return 200 with the right file; `/evidence` 302 to the fixed GitHub URL; `/api/rentals` unchanged; `/mcp` 404; POST 405; public read-only mode still enforces Host, Origin and MOCK-only.

Deployment is a separate owner approval.

### Demo documents

- `docs/submission/demo-script.md`: rewrite as six scenes A to F (below), with Scene C marked as the local dashboard.
- New recording checklist in the same file: two terminals, the exact stop and restart commands for the livestream provider, and the check that the provider is back before release.
- `docs/demo/video/README.md`: take log for the final recording, including failed attempts.
- `docs/submission/evidence-map.md`: add the rows of the Task 016 claim table that are missing (agent integration: the recorded session).

## Storyboard (about 3:00)

| Time | Scene | Screen |
|---|---|---|
| 0:00–0:15 | A. Product introduction | `payg.egpivo.dev` landing page |
| 0:15–1:15 | B. Real Claude Code session | Claude Code (left) and local dashboard (right): discover, reserve, activate, payment evidence, six-node structure, start livestream |
| 1:15–1:45 | C. Live dashboard | same rental: six-node tree, LIVE, payment evidence, provider details, release obligations |
| 1:45–2:20 | D. Failure and recovery | stop the livestream provider, UNKNOWN / STALE and PARTIAL, ask the agent, restart the same process, back to LIVE / COMPLETE |
| 2:20–2:45 | E. Release and verification | agent releases; every node ENDED, every obligation done, no duplicate payment |
| 2:45–3:00 | F. Technical evidence | evidence map and repository; MOCK vs TestNet rental vs Phase 0 |

Recording is done by the owner on the real desktop. Editing only trims waiting time; tool output is never altered. AI narration, if used, is disclosed. English captions are included.

## Out of scope

Payment core, GuardedSigner, rental lifecycle, new payment paths, Web AI, Remote MCP, OAuth, wallets, TestNet or MainNet operations, unrelated Cloudflare projects.

## Risks

- **Release during an outage:** release must wait until the provider is back, or the obligation stays open. The checklist includes the check.
- **Repository visibility:** the repository is private. Scene F and `/evidence` only work for judges after the owner makes it public.
- **Deadline:** 2027-01-01 02:29 UTC+8 (2026-12-31 18:29 UTC). Web and documents about half a day; recording and editing about half a day.
