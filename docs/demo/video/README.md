# Demo video (Task 013)

**MOCK settlement: nothing is sent to a blockchain.**

The video shows a real Claude Code session using the `payg-rentals` plugin. The PAYG dashboard runs beside it on real local processes (127.0.0.1). Both panels are recorded live in one run and placed side by side at 1920×1080, 30 fps.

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
- `npm run demo:video:post <dir>` (`apps/e2e/src/video-post.ts`) adds a title card and a closing card around the **uncut** live recording, and writes the English captions.
- **No cuts inside the live part.** Waiting time is real. The pause after each answer is a fixed 7 s reading pause in the run itself.

## Files
- [payg-demo-run.json](payg-demo-run.json): the recorded run. It contains events with timestamps, every tool call and answer, and the dashboard state after each scene. `problems: []`.
- [payg-demo-captions.en.srt](payg-demo-captions.en.srt): English captions, timed from the recorded events.
- [title-card.png](title-card.png), [closing-card.png](closing-card.png).
- The MP4 is not stored in the repository. It is published on YouTube, after owner review.

## Take log
| Take | Result | Note |
|---|---|---|
| Rehearsal 1 | pass | A ✓ was shown for tool results that could not be parsed. The display was fixed so a ✓ appears only on a confirmed `ok: true`. |
| Rehearsal 2 | pass | Answers stayed on screen too briefly, so a 7 s reading pause was added. |
| Take 1 | **fail (discarded)** | In scene 2 the PAYG MCP server inside Claude Code disconnected. The agent correctly said it could not act, and the checks failed the run. Likely cause: the previous turn's MCP process was still exiting and holding the profile's store lock. PAYG fails closed on a stale lock by design. The recorder now waits for the previous MCP process to exit before each turn. |
| **Take 2** | **pass: used for review** | 2:57 including cards |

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

## Known wording in the recorded answers
- Scene 1 says "0.200000 ASA units". The amount is 0.2 of the demo asset (USDC in the design), and it is MOCK.
- The agent's text is kept verbatim.
