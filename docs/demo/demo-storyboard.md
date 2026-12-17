# Demo Storyboard — Exclusive Test Equipment Rental

Target length: ≤ 3 min video. Network: Algorand TestNet. Prices are illustrative.

## Setup
- Device `dev-scope-01`: "Bench Oscilloscope (simulated)", exclusive, operations `measure` and `self_test`. The `measure` result is deterministic: `seed = hash(rentalId, sequence)`, giving reproducible waveform statistics.
- Pricing: 300 s → 0.05 USDC (`amount "50000"`); hold 90 s; refundPolicy `none`.
- Agent A: Claude Code with the rental-mcp plugin and session account A (funded with 1 USDC + a little ALGO as a buffer; Phase 0 observed the facilitator paying all fees on TestNet). Agent B: a second Claude Code profile with its own credentials, session account B, payment journal and session state (nothing shared with Agent A).
- Screen layout: left = Agent A terminal · right = Agent B terminal · bottom strip = provider event log + device panel (`busy`, current operation count) · a pop-over with the explorer on each txid.
- Demo durations are short (300 s) so expiry and release are visible.
- No raw renterKey or accessToken is ever shown on screen or in the logs: the terminals show `accessTokenRef` and hash prefixes only.
- Confirmation times on screen are whatever TestNet gives; the narration does not promise a fixed number.

## Scenes
| # | Actor | Action (tool) | Expected output on screen | Point made |
|---|---|---|---|---|
| 1 | A | "Find test equipment I can rent" → `list_resources` | `dev-scope-01 available, 0.05 USDC / 5 min, exclusive` | discovery |
| 2 | A | `get_resource` | pricing, hold 90 s, **refundPolicy: none**, policyCheck ok | conditions disclosed |
| 3 | A | `reserve_resource(dev-scope-01, 300)` | `rnt_A HELD, amount 0.05, holdUntil …`; device panel: busy | reservation before money |
| 4 | A | `activate_rental(rnt_A)` | 402 → policy ok → signed TX1 → `ACTIVE until 12:05:00`; TX1 link | x402 + Algorand proof |
| 5 | A | `operate_device(rnt_A, measure)` | `{vpp: 3.31, freq: 1000.2 Hz, seq 1}` | real use of an owned resource |
| 6 | B | `list_resources` → `reserve_resource(dev-scope-01, 300)` | **`OCCUPIED until 12:05:00`**; B journal: **0 signatures**, B balance unchanged | losers never pay |
| 7 | B | (illustrative) calls the device with no or a wrong token | `401` / `403 RENTAL_NOT_ACTIVE` | the device enforces ownership |
| 8 | A | `renew_rental(rnt_A, 300)` | quote 0.05 → TX2 → `previousUntil 12:05:00 → newUntil 12:10:00` (extends, not reset) | renewal = new payment, extended time |
| 9 | A | `operate_device(rnt_A, measure)` | `seq 2` result | |
| 10 | A | `release_rental(rnt_A, confirm)` | `ENDED, unusedSec ≈ 480, refund 0 (policy none)`; device panel: free | early release |
| 11 | A | `operate_device` again | `403 RENTAL_NOT_ACTIVE` | release is immediate |
| 12 | B | `reserve_resource` → `activate_rental` → `operate_device` | `rnt_B ACTIVE`, TX3, result | resource changes hands |
| 13 | A | `get_rental(rnt_A)` (the MCP attaches A's renterKey; B cannot read A's rental) | 2 payments, both `chainCheck.verified: true` (on-chain); times/state marked `attestedBy: provider` | evidence: payments on-chain, rental state provider-attested |
| 14 | — | README tx table | TX1/TX2/TX3 explorer links | transaction proof |

## API access vs. rental ownership (narration line at scene 7)
"With pay-per-call, B could just pay and get in. Here, A owns the device until 12:05. B is refused before it pays, and the device itself rejects anyone who isn't the current renter."

## Failure demos (optional, if time allows; otherwise covered by tests)
- Policy: set the per-tx cap to 0.01, then `reserve_resource` → `POLICY_DENIED` before any hold.
- Unknown renewal outcome: kill the MCP during `renew_rental`, restart, retry → the MCP reconciles TX2 by txid and reports it; **no second signature**.
- Hold expiry: reserve and wait 90 s → `activate_rental` → `HOLD_EXPIRED`, nothing signed.

## Recording checklist
- Pre-fund accounts; pre-opt-in the provider to USDC.
- Run with a fresh DB; capture txids; paste them into the README.
- Have a fallback screen capture of the explorer in case it is slow.
