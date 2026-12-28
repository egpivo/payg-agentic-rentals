# Demo video

## Final submission video (Task 016, 2026-12-28)

**https://www.youtube.com/watch?v=whQJi_HeD0A** · 3:41 · 1920×1080 · English captions: [payg-final-captions.en.srt](payg-final-captions.en.srt)

**The agent session is MOCK settlement on a local runtime: nothing is sent to a blockchain. The TestNet clip near the end is the one real single-provider TestNet rental from 2026-12-26.**

The owner operated real Claude Code with the installed `payg-rentals` plugin, against `npm run payg:up` on the owner's Mac, with the local dashboard (`http://127.0.0.1:8790`, header *LOCAL DEMO · MOCK MODE*) beside it. One screen recording (take 4, 5:31), rental `rnt_fb535445-d17b-4e1e-9f91-8942040a8fce`. No recorder script drove the session and no scene was machine-checked during recording; the frames below were checked by reviewing the recording.

| Time | Scene | Source |
|---|---|---|
| 0:00–0:16 | Problem and positioning (card) | rendered card |
| 0:16–0:38 | A. Landing page, payg.egpivo.dev | take 4, real time |
| 0:38–0:58 | Architecture (card) | rendered card, checked against `apps/rental-mcp/src/payments/`, `apps/composite-provider/src/orchestrator.ts` |
| 0:58–1:40 | B. What can I rent → rent and activate the media campaign → payment confirmed (MOCK) → six-node tree → start the livestream | take 4, 2.8× |
| 1:40–1:58 | C. Same rental on the local dashboard | take 4, 1.4× |
| 1:58–2:40 | D. Livestream provider paused (`kill -STOP`): livestream UNKNOWN, event and campaign PARTIAL, "Degraded"; agent names the livestream; same process resumed (`kill -CONT`): every layer LIVE / COMPLETE | take 4, 2× |
| 2:40–3:02 | E. Agent releases: every node ENDED, 2/2 and 3/3 released, 5/5 obligations done with evidence, one payment | take 4, 1.8× |
| 3:02–3:20 | F. Evidence map on GitHub | take 4, 2.4× |
| 3:20–3:36 | One TestNet rental on the Lora explorer | clip from the 2026-12-27 cut (below) |
| 3:36–3:41 | Closing card: MOCK, one TestNet rental, no MainNet, prototype, AI voice | rendered card |

Edits (local one-off ffmpeg scripts, not repository tooling): only speed changes on waiting time; the order of actions is unchanged; agent and dashboard output are not altered; nothing that failed in take 4 was cut. Narration: **AI-generated voice (MiniMax `speech-02-hd`, `English_Trustworthy_Man`)**; only the narration text was sent to MiniMax. The narration avoids naming the MOCK amount. Loudness normalized to −16 LUFS.

Take log:

| Take | Date | Result |
|---|---|---|
| Stage 4 rehearsal | 2026-12-28 | Scripted MCP client through the plugin launcher, rental `rnt_db3f603c…`: outage (SIGSTOP) → UNKNOWN/PARTIAL → SIGCONT → COMPLETE → release, 5/5 obligations done, 1 payment. Not recorded as video. |
| 1–2 | 2026-12-28 | Not provided for review; not used. |
| 3 | 2026-12-28 | **Not used.** The paused process was the venue provider, not the livestream (process ids changed after a restart), and the 3-minute rental expired before release, so the end was an expiry, not a release. |
| 4 | 2026-12-28 | **Used.** All scenes A–F as planned. |

## Earlier: owner hands-on cut (2026-12-27, superseded)

**Main part: MOCK settlement, nothing is sent to a blockchain. Last 16 s: one real Algorand TestNet transaction, shown on a public explorer.**

The owner operated Claude Code personally, using the `payg-rentals` plugin, with the PAYG console open beside it on local provider processes. It was recorded on the owner's Mac on 2026-12-25 as two screen recordings. Nothing was scripted by a recorder, and no scene was checked automatically during recording.

Scenes, in order:
1. Setup, sped up: `payg:up` starts PAYG locally in MOCK mode, the console opens, and Claude Code connects.
2. One request: a media campaign for a product launch. PAYG offers one package built from other rentals (event package with venue, AV and livestream, plus ads).
3. Reserve and spending-policy check. Every tool call waits for the user's approval.
4. Activation pays 0.2 USDC in MOCK settlement. The console shows one rental and 6 providers: 2 composite, 4 independent.
5. Use: unlock the venue, power on AV, start the stream, publish the ad. All four succeed. The console does not record operations yet, so the tool responses are shown in the agent panel.
6. Release: every layer ENDED, all 5 release obligations done, each with recorded evidence.
7. TestNet clip (16 s): the payment of the one real single-provider TestNet rental from 2026-12-26 (0.05 TestNet USDC, fee 0 sponsored by the facilitator, block 70587431), then the provider account holding 0.05 USDC. Both are pages of the public Lora explorer, captured with a headless browser on 2026-12-27. Transaction ids and evidence: `docs/operations/evidence/e1/README.md`.

This cut does **not** show a provider outage and recovery. That scene is in the automated Take 5 recording below and in the tests listed in `docs/demo/EVIDENCE.md`.

Edits (local one-off ffmpeg scripts, not repository tooling):
- Recording 1, 0:00–1:03 (setup and waiting): played 6× faster. 1:03–2:36: real time.
- Recording 2: real time, appended. The last frame is held 3 s.
- Narration: **AI-generated voice (MiniMax `speech-02-hd`, `English_Trustworthy_Man`)**. Only the narration text was sent to MiniMax.
- TestNet clip appended: title card, explorer pages with a slow zoom, and a caption bar.
- Total length 2:57, 1920×1206, 30 fps.

## Earlier: Take 5 automated recording (not the submission video)

**MOCK settlement: nothing is sent to a blockchain.**

The video shows a real Claude Code session using the `payg-rentals` plugin. The PAYG dashboard runs beside it on real local provider processes (127.0.0.1). Both panels are recorded live in one run and placed side by side at 1920×1080, 30 fps.

## How it was made
- `PAYG_RECORD_REAL_AGENTS=1 npm run demo:video` (`apps/e2e/src/record-video.ts`):
  - starts the `payg:up` topology;
  - runs 7 prompts in one Claude Code session;
  - performs the two operator actions: stop the livestream provider, then restore it;
  - records both panels.
- After every scene, the run reads the dashboard API as ground truth and **fails** if the state is not the one the scene claims:
  - all 6 layers ACTIVE after renting;
  - evidence read with `get_payment_evidence`;
  - livestream started via `event/livestream/start_stream`;
  - PARTIAL with the livestream not LIVE and not ACTIVE during the outage;
  - every layer LIVE, COMPLETE and ACTIVE after restore;
  - every layer ENDED, every release obligation done, after release, inside the 180 s rental.
- It also checks that any money mentioned in an answer is labelled MOCK. The record is secret-scanned, and local paths are scrubbed.
- `npm run demo:video:post <dir>` (`apps/e2e/src/video-post.ts`) adds a title card and a closing card, and writes the English captions. It shortens **only the agent's thinking time**: inside a scene, any gap longer than 5 s between two visible changes (prompt, tool call, answer) is cut down to 4 s. Nothing is reordered, added or taken from another run.
- The cuts are listed in [payg-demo-edits.json](payg-demo-edits.json): 8 cuts removing 41.9 s from the 187 s live recording. The 7 s reading pause after each answer is never cut.

## Voice-over and captions (final cut)
- **Voice: AI-generated (MiniMax)**, by owner decision on 2026-12-23. This replaces the earlier plan for a human voice-over. The voice is MiniMax `speech-02-hd`, `English_Trustworthy_Man`. Only the narration text below was sent to MiniMax.
- Each caption line was voiced separately and placed at its caption's start time. The last line is sped up 1.08× to fit; no other line needed it.
- The title card is 14 s and the closing card 16 s, so the narration fits. Total length is **2:55**. The closing card says the voice is AI-generated.
- Captions are burned in, in a band below the picture: the recording is scaled to 90% so captions never cover the agent's answers or the dashboard. The same captions are in the SRT for YouTube.
- The narration and caption-burn steps were run as local one-off scripts (MiniMax TTS → ffmpeg mix). They are not part of the repository tooling.

## Files
- [payg-demo-run.json](payg-demo-run.json): the recorded run. It contains events with timestamps, every tool call and answer, and the dashboard state after each scene. `problems: []`.
- [payg-demo-captions.en.srt](payg-demo-captions.en.srt): English captions, timed from the recorded events and mapped through the edit list.
- [payg-demo-edits.json](payg-demo-edits.json): the edit list (raw-recording time ranges removed).
- [title-card.png](title-card.png), [closing-card.png](closing-card.png).
- The MP4 is not stored in the repository. It is published on YouTube, after owner review.

## Take log
| Take | Result | Note |
|---|---|---|
| Rehearsal 1 | pass | A ✓ was shown for tool results that could not be parsed. The display was fixed so a ✓ appears only on a confirmed `ok: true`. |
| Rehearsal 2 | pass | Answers stayed on screen too briefly, so a 7 s reading pause was added. |
| Take 1 | **fail (discarded)** | In scene 2 the PAYG MCP server inside Claude Code disconnected. The agent correctly said it could not act, and the checks failed the run. Likely cause: the previous turn's MCP process was still exiting and holding the profile's store lock. PAYG fails closed on a stale lock by design. The recorder now waits for the previous MCP process to exit before each turn. |
| Take 2 | pass, superseded | 2:57 uncut. On owner review, two wording issues were found: the price was shown as "0.200000 ASA units", and "real local providers" could suggest production providers. |
| Fix | — | The shared skill now converts base units with `decimals` and names ASA 10458941 as USDC (catalog: Algorand TestNet USDC, 6 decimals), giving "0.2 USDC (MOCK)". The recorder fails a run on raw base units, on "ASA units", or on 0.2 without "USDC". The header and title card now say "real local provider processes". |
| Take 3 | pass, not used | The wording was correct, but model responses were slower, so it ran 3:30 uncut. |
| Take 4 | **fail (discarded)** | The agent did not state the provider count in scene 2. The scene 2 prompt now also asks how many providers are involved. |
| **Take 5** | **pass: approved by the owner (2026-12-23), including the thinking-time cuts** | Every check passes (`problems: []`). Live recording 187 s; thinking time shortened by 41.9 s (8 cuts); **2:46** including cards. |

## Narration script (human voice-over; the same text is in the captions)
| Scene | Narration |
|---|---|
| Title | What happens when an AI agent needs to rent something, pay for it, use it, and give it back? Even when something goes wrong? This is PAYG. Every payment in this video is simulated. |
| 1 Discover | Agents can already pay per request. But a livestream slot, a venue or a device isn't a request. It's something you hold, use and return. |
| 2 Rent | The agent reserves first, and pays only against that reservation, inside a spending policy it cannot change. This one campaign is six providers: two packages and four independent providers, each renting from the next. |
| 3 Evidence | Every step leaves evidence you can inspect. Here it is labelled mock: no blockchain, no explorer link. Simulated settlement is never shown as on-chain. |
| 4 Livestream | Paying isn't the goal. Using the resource is. The agent starts the livestream through the exact operation the package exposes. |
| 5 Outage | Now we take the livestream provider down. PAYG doesn't pretend: the livestream is unknown, and the whole package is marked partial. |
| 6 Recovered | When the provider comes back, PAYG checks every layer again before it calls the rental live and complete. |
| 7 Release | Finally, release. It travels down every layer, and every provider confirms it ended. Every release obligation is done. |
| Closing | An agent doesn't just pay for a service. It acquires access, manages the rental, and makes sure everything is released when the job is done. Run it yourself: npm run payg:up. |

## Wording check (Take 5)
Every answer was read in full. Prices are "0.2 USDC (MOCK)". There are 6 providers: 2 composite packages and 4 independent. The livestream is UNKNOWN / PARTIAL during the outage and LIVE / COMPLETE after the restore. Every layer is ENDED, with release obligations done, after the release. No factual errors were found.
