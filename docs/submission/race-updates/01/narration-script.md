# Race Update 01 — narration script with timings

**Title:** Why AI Agents Need Resource Rentals · **Length:** 1:50.05 (110.05 s) · English narration, English subtitles ([race-update-01.en.srt](race-update-01.en.srt)).

**Draft voice track:** AI-generated with a local TTS engine, [Piper](https://github.com/rhasspy/piper) 2023.11.14-2, voice `en_US-joe-medium` (dataset licence CC0), speed `length_scale 0.9`, loudness normalized to −16 LUFS. Nothing was sent to a cloud TTS service. The closing card says "Voice: AI-generated (local Piper TTS)". If the owner records their own voice-over, read the lines below at the given start times (each line must fit before the next start) and change that closing-card line.

Timings are the start and end of each spoken line in the final MP4. The subtitle file uses the same start times.

### 1. Problem

| # | Start | End | Line (subtitle text) |
|---|---|---|---|
| 1 | 0:00.6 | 0:04.1 | Race Update 01: why AI agents need resource rentals. |
| 2 | 0:04.4 | 0:06.3 | Agents can already pay per request. |
| 3 | 0:06.6 | 0:10.7 | But a device, a venue or a livestream slot isn't a request. |
| 4 | 0:11.0 | 0:14.8 | The agent has to hold it, switch it on, use it, and give it back. |
| 5 | 0:15.1 | 0:18.0 | A one-time payment can't tell you whether any of that happened. |

### 2. Product

| # | Start | End | Line (subtitle text) |
|---|---|---|---|
| 6 | 0:18.8 | 0:22.7 | So I'm building PAYG: one rental lifecycle for agents. |
| 7 | 0:23.0 | 0:26.3 | Reserve: an exclusive hold, before any money moves. |
| 8 | 0:26.6 | 0:33.1 | Authorize is the pay step: the owner's spending policy approves it, then it's settled over x402. |
| 9 | 0:33.4 | 0:36.2 | Activate: only after that exact quote is settled. |
| 10 | 0:36.5 | 0:39.4 | Use: status is observed, never assumed. |
| 11 | 0:39.7 | 0:43.6 | Release: every hold ends and every obligation is closed. |

### 3. Engineering progress

| # | Start | End | Line (subtitle text) |
|---|---|---|---|
| 12 | 0:44.4 | 0:49.8 | Here's where it stands. The public site is live at payg.egpivo.dev. |
| 13 | 0:50.1 | 0:54.5 | The dashboard is a read-only MOCK demo: simulated payments, no blockchain. |
| 14 | 0:54.8 | 0:56.1 | The pitch deck is there too. |
| 15 | 0:56.4 | 1:03.1 | One real result so far: on 26 December, one single-provider rental ran end to end on Algorand TestNet. |
| 16 | 1:03.4 | 1:10.7 | 0.05 TestNet USDC, fees sponsored by the facilitator. Here it is on the Lora explorer. |
| 17 | 1:11.0 | 1:15.2 | Composite rentals, recovery and refunds have only run in MOCK. |

### 4. Learning

| # | Start | End | Line (subtitle text) |
|---|---|---|---|
| 18 | 1:16.0 | 1:19.2 | The hard part: keeping rental state and payment state consistent. |
| 19 | 1:19.5 | 1:25.2 | Each payment moves through a journal, and once signed it is never signed again, so a crash can't pay twice. |
| 20 | 1:25.5 | 1:31.7 | The TestNet run still exposed a bug: the indexer sent a next-token even for a one-transaction lookup. |
| 21 | 1:32.0 | 1:37.4 | My code rejected it as partial, so the paid rental stayed labelled testnet_pending. Safe, but wrong. |
| 22 | 1:37.7 | 1:41.8 | PR #46 accepts it only for a single exact match. |

### 5. Next

| # | Start | End | Line (subtitle text) |
|---|---|---|---|
| 23 | 1:42.6 | 1:46.2 | Next: Solana integration. It's planned, not started. |
| 24 | 1:46.5 | 1:48.5 | I'll share what I learn in the next update. |



## TTS spelling

For lines where the spoken text differs from the subtitle, the TTS was given this text so it would pronounce it correctly. A human reader can read the subtitle text.

| # | Text sent to the TTS |
|---|---|
| 1 | Race update one. Why AI agents need resource rentals. |
| 3 | But a device, a venue, or a livestream slot, isn't a request. |
| 6 | So I'm building P A Y G. One rental lifecycle for agents. |
| 8 | Authorize is the pay step. The owner's spending policy approves it, then it's settled over x four oh two. |
| 9 | Activate, only after that exact quote is settled. |
| 10 | Use. Status is observed, never assumed. |
| 11 | Release. Every hold ends, and every obligation is closed. |
| 12 | Here's where it stands. The public site is live at pay g dot e g pivo dot dev. |
| 13 | The dashboard is a read-only mock demo. Simulated payments, no blockchain. |
| 15 | One real result so far. On December twenty sixth, one single-provider rental ran end to end on Algorand TestNet. |
| 16 | Zero point zero five TestNet U S D C, fees sponsored by the facilitator. Here it is on the Lora explorer. |
| 17 | Composite rentals, recovery, and refunds, have only run in mock. |
| 19 | Each payment moves through a journal, and once signed, it is never signed again, so a crash can't pay twice. |
| 20 | The TestNet run still exposed a bug. The indexer sent a next token, even for a one-transaction lookup. |
| 21 | My code rejected it as partial, so the paid rental stayed labelled testnet pending. Safe, but wrong. |
| 22 | Pull request forty six accepts it, only for a single exact match. |

## Sources for every claim

| Line | Claim | Source |
|---|---|---|
| 6–11 | Reserve, Authorize, Activate, Use, Release; Authorize is the pay step (policy, then x402) | `docs/submission/deck/deck.html` slide 4, `docs/submission/deck/README.md` row 4; landing page "Six steps" |
| 12–14 | Public site, read-only MOCK dashboard, /pitch | live captures of payg.egpivo.dev on 2027-01-01 (dashboard banner: "MOCK settlement — payments are simulated") |
| 15–16 | One single-provider rental on Algorand TestNet on 2026-12-26; 0.05 TestNet USDC; fee sponsored by the facilitator (payer fee 0) | PR #45, `docs/operations/evidence/e1/README.md`, `payment-tx.json`, `payment-group.json`; Lora explorer capture |
| 17 | Composite rentals, recovery, refunds are MOCK-only | deck slide 5 "Not yet"; `docs/demo/video/README.md` |
| 19 | Payment journal states; once signed, never signed again; a crash never pays twice | `apps/rental-mcp/src/payments/journal.ts` header comment; deck slide 4 "payment journal, so a crash never pays twice" |
| 20–21 | Indexer `next-token` on a txid lookup, treated as partial, label stayed `testnet_pending`; failed on the safe side | `docs/operations/evidence/e1/README.md` "Finding"; `mcp-rental-run.log` (`"settlement":"testnet_pending"`) |
| 22 | PR #46 accepts `next-token` only for a single exact match | PR #46; `docs/operations/evidence/e1/reread-after-fix/README.md` (before: `unknown` → `testnet_pending`; after: `present` → `testnet`) |
| 23 | Solana integration: planned, not started | `/pitch` "What is real and what is simulated" box |
