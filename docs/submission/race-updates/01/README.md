# Race Update 01 — Why AI Agents Need Resource Rentals

Draft for the Superteam Vietnam Build Station Winter Challenge, "Race Updates" bounty (https://superteam.fun/earn/listing/build-station-winter-challenge-race-updates): up to 2 minutes, English, with subtitles; post on X tagging @SuperteamVN and @solana with #WinterChallenge #RaceUpdates.

**Status: draft for owner review. Nothing has been uploaded, posted or submitted.**

| File | What |
|---|---|
| [narration-script.md](narration-script.md) | Narration with timings, TTS spelling, and a source for every claim |
| [race-update-01.en.srt](race-update-01.en.srt) | English subtitles (also burned into the MP4) |
| [x-caption.md](x-caption.md) | X post caption |

The MP4 (1920×1080, 30 fps, H.264 + AAC, 110.05 s) and the key-frame stills are not in git; the worker's report gives their local paths.

## How it was made

- **Footage:** only real screenshots. payg.egpivo.dev (landing, `/dashboard` Overview and Payments, `/pitch` slides 1 and 5), the Lora explorer page for tx `5EZLVJU5ZGNXSWNWPM276ETQ2LTLRXBRXT4SUIQIIKHKVKQX7LWQ`, and public GitHub pages of this repo (PR #46, `journal.ts`, the E1 evidence README). All were captured with Playwright 1.66.1 headless Chromium on 2027-01-01. The live site is read-only MOCK. Motion is limited to one scroll down the landing page. The rest are stills and crops; nothing on any page was edited.
- **Cards:** the title, problem, lifecycle (five steps, same mapping as the deck), learning, `testnet_pending` before/after table (values copied from `reread-after-fix/README.md`), and Next are rendered HTML cards.
- **Labels:** every real screen has a top bar. **MOCK** (purple) is on both dashboard scenes. **REAL · Algorand TestNet** (green) is only on the Lora transaction. **LIVE SITE** is on the landing page and `/pitch`, and **REPO** is on the GitHub pages.
- **Not reused:** the 3:41 demo (https://www.youtube.com/watch?v=whQJi_HeD0A). Its source recording is not in the repo or in the recorder output on this machine, so no clip of it is used. The original is unchanged. The Task 013 recorder (`npm run demo:video`) drives a real Claude Code session against a local MOCK runtime. It was not re-run because this video needed captures of the public site.
- **Environment workaround:** the worker machine had no root, no system ffmpeg, and was missing Chromium's shared libraries (libglib, NSS and others). The Ubuntu 24.04 packages were downloaded with `apt-get download` and unpacked into a user directory with `dpkg -x`, then loaded with `LD_LIBRARY_PATH`. A static ffmpeg build (BtbN, GPL, with libx264 and libass) was used. No CI capture was needed.
- **Voice:** local Piper TTS, see [narration-script.md](narration-script.md).

## Scene list (final MP4)

| # | Time | Source | Label | Note |
|---|---|---|---|---|
| 1 | 0:00.0–0:04.2 | card: title |  |  |
| 2 | 0:04.2–0:18.7 | card: problem |  |  |
| 3 | 0:18.7–0:22.9 | landing page (hero) | LIVE SITE |  |
| 4 | 0:22.9–0:26.5 | card: life0 |  |  |
| 5 | 0:26.5–0:33.2 | card: life1 |  |  |
| 6 | 0:33.2–0:36.4 | card: life2 |  |  |
| 7 | 0:36.4–0:39.6 | card: life3 |  |  |
| 8 | 0:39.6–0:44.3 | card: life4 |  |  |
| 9 | 0:44.3–0:50.0 | landing page, scroll | LIVE SITE |  |
| 10 | 0:50.0–0:54.6 | dash_overview.png | MOCK |  |
| 11 | 0:54.6–0:56.3 | slide_1.png | LIVE SITE | /pitch |
| 12 | 0:56.3–1:00.1 | slide_5.png | LIVE SITE | /pitch · slide 5 |
| 13 | 1:00.1–1:03.3 | lora_tx.png | REAL · TestNet | lora.algokit.io |
| 14 | 1:03.3–1:10.8 | lora_tx.png | REAL · TestNet | lora.algokit.io · tx 5EZLVJU5…7LWQ · round 70587431 |
| 15 | 1:10.8–1:15.8 | dash_payments.png | MOCK | six-provider campaign-01 |
| 16 | 1:15.8–1:19.3 | card: learning |  |  |
| 17 | 1:19.3–1:25.4 | gh_journal.png | REPO | apps/rental-mcp/src/payments/journal.ts |
| 18 | 1:25.4–1:31.8 | gh_e1_full.png | REPO | docs/operations/evidence/e1/README.md (PR #45) |
| 19 | 1:31.8–1:37.6 | card: pending |  |  |
| 20 | 1:37.6–1:42.4 | gh_pr46.png | REPO | PR #46 (merged) |
| 21 | 1:42.4–1:50.0 | card: next |  |  |


## Accuracy checklist

- [x] MOCK footage is labelled MOCK on screen (dashboard scenes).
- [x] Real TestNet execution is only the one single-provider rental (2026-12-26, 0.05 TestNet USDC).
- [x] Composite rentals, recovery and refunds are described as MOCK-only.
- [x] Solana: "planned, not started" only.
- [x] No invented users, customers or transactions. The closing card says "No users, customers or revenue yet".
- [x] The AI voice is disclosed on the closing card.
- [ ] Owner review: voice (keep the TTS or record your own), caption, and any STVN sessions to list in the Earn "Anything Else" field (not known to the worker, so not included).
