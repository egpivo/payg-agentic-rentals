// `npm run demo:video:post <dir>` (Task 013): turn a demo:video recording into the review cut.
// Adds a title card and a closing card around the UNCUT live recording, and writes English captions
// (SRT) timed from the recorded events. The narration lines are the voice-over script (the owner chose an
// AI voice, MiniMax, disclosed on the closing card). Inputs and outputs stay in <dir>.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const dir = process.argv[2];
if (!dir) throw new Error("usage: video-post.ts <recording dir>");
const run = JSON.parse(readFileSync(join(dir, "payg-demo-run.json"), "utf8"));
if (run.problems.length) throw new Error(`recording has problems: ${run.problems.join("; ")}`);

const TITLE_SEC = 14;
const CLOSE_SEC = 16;
// Narration: explains why each step matters; the screen already shows what happens.
export const NARRATION: Record<string, string[]> = {
  title: [
    "What happens when an AI agent needs to rent something, pay for it, use it, and give it back?",
    "Even when something goes wrong? This is PAYG. Every payment in this video is simulated.",
  ],
  "1-discover": [
    "Agents can already pay per request.",
    "But a livestream slot, a venue or a device isn't a request. It's something you hold, use and return.",
  ],
  "2-rent": [
    "The agent reserves first, and pays only against that reservation, inside a spending policy it cannot change.",
    "This one campaign is six providers: two packages and four independent providers, each renting from the next.",
  ],
  "3-evidence": [
    "Every step leaves evidence you can inspect.",
    "Here it is labelled mock: no blockchain, no explorer link. Simulated settlement is never shown as on-chain.",
  ],
  "4-livestream": [
    "Paying isn't the goal. Using the resource is.",
    "The agent starts the livestream through the exact operation the package exposes.",
  ],
  "5-outage": [
    "Now we take the livestream provider down.",
    "PAYG doesn't pretend: the livestream is unknown, and the whole package is marked partial.",
  ],
  "6-recovered": ["When the provider comes back,", "PAYG checks every layer again before it calls the rental live and complete."],
  "7-release": [
    "Finally, release. It travels down every layer,",
    "and every provider confirms it ended. Every release obligation is done.",
  ],
  closing: [
    "An agent doesn't just pay for a service. It acquires access, manages the rental,",
    "and makes sure everything is released when the job is done. Run it yourself: npm run payg:up.",
  ],
};

const card = (body: string) => `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:#0d1117;color:#e6edf3;
font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;display:flex;flex-direction:column;justify-content:center;padding:0 160px;box-sizing:border-box">
${body}<div style="position:absolute;top:40px;right:60px;background:#9e6a03;color:#fff;font-weight:700;padding:8px 18px;border-radius:8px;font-size:26px">MOCK settlement · no blockchain</div></body></html>`;
const TITLE = card(`<div style="font-size:40px;color:#8b949e">PAYG Agentic Rentals</div>
<div style="font-size:84px;font-weight:800;margin:18px 0 30px">Renting is a lifecycle,<br>not a payment.</div>
<div style="font-size:38px;color:#c9d1d9;line-height:1.4">An AI agent rents a bundle of six providers, pays, uses it,<br>survives a provider outage, and gives everything back.</div>
<div style="font-size:30px;color:#8b949e;margin-top:40px">Real Claude Code session · real local provider processes · simulated (MOCK) payments</div>`);
const CLOSE = card(`<div style="font-size:64px;font-weight:800;margin-bottom:30px">Verify it yourself</div>
<div style="font-size:34px;line-height:1.7;font-family:ui-monospace,Menlo,monospace;color:#79c0ff">npm ci &amp;&amp; npm run payg:up<br>npm run demo:e2e · npm run demo:visibility · npm test</div>
<div style="font-size:32px;line-height:1.6;margin-top:30px;color:#c9d1d9">Evidence index: <span style="font-family:ui-monospace,Menlo,monospace">docs/demo/EVIDENCE.md</span></div>
<div style="font-size:30px;line-height:1.6;margin-top:30px;color:#8b949e">The agent's thinking time is shortened; nothing is reordered (edit list in the repo). Voice: AI-generated (MiniMax).<br>Not shown, not claimed: on-chain settlement of a rental (TestNet / MainNet),<br>renewal by agents, refund settlement, real third-party providers.</div>`);

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
for (const [name, html] of [
  ["title", TITLE],
  ["closing", CLOSE],
] as const) {
  await page.setContent(html);
  await page.screenshot({ path: join(dir, `${name}.png`) });
}
await browser.close();

const ff = (args: string[]) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args]);
const still = (png: string, sec: number, out: string) =>
  ff(["-loop", "1", "-t", String(sec), "-i", png, "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-crf", "18", out]);
still(join(dir, "title.png"), TITLE_SEC, join(dir, "title.mp4"));
still(join(dir, "closing.png"), CLOSE_SEC, join(dir, "closing.mp4"));
const rawFull = Number(
  execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(dir, "payg-demo-raw.mp4")]).toString(),
);
// Edit list: only the agent's thinking time is shortened. Inside each scene, any gap longer than
// MAX_GAP between two visible changes (prompt, tool call, answer) is cut down to MAX_GAP, with half
// kept after the earlier change and half before the later one. Nothing is reordered or added.
const MAX_GAP = 4;
const cuts: [number, number][] = [];
for (const scene of new Set(run.events.filter((e: any) => e.scene).map((e: any) => e.scene as string))) {
  const marks = run.events
    .filter((e: any) => e.scene === scene && ["prompt", "tool", "answer"].includes(e.kind))
    .map((e: any) => e.t as number)
    .sort((a: number, b: number) => a - b);
  for (let i = 1; i < marks.length; i++)
    if (marks[i] - marks[i - 1] > MAX_GAP + 1) cuts.push([marks[i - 1] + MAX_GAP / 2, marks[i] - MAX_GAP / 2]);
}
cuts.sort((a, b) => a[0] - b[0]);
const keep: [number, number][] = [];
let from = 0;
for (const [a, b] of cuts) {
  keep.push([from, a]);
  from = b;
}
keep.push([from, rawFull]);
/** Raw-recording time → edited-recording time. */
const mapT = (t: number) => t - cuts.reduce((acc, [a, b]) => acc + (t >= b ? b - a : t > a ? t - a : 0), 0);
const rawSec = mapT(rawFull);
const parts = keep.map(([a, b], i) => `[0:v]trim=start=${a.toFixed(3)}:end=${b.toFixed(3)},setpts=PTS-STARTPTS[k${i}]`);
const live = join(dir, "payg-demo-live-edited.mp4");
ff([
  "-i",
  join(dir, "payg-demo-raw.mp4"),
  "-filter_complex",
  `${parts.join(";")};${keep.map((_, i) => `[k${i}]`).join("")}concat=n=${keep.length}:v=1:a=0,fps=30,format=yuv420p[v]`,
  "-map",
  "[v]",
  "-c:v",
  "libx264",
  "-crf",
  "18",
  live,
]);
writeFileSync(
  join(dir, "payg-demo-edits.json"),
  `${JSON.stringify({ rule: `gaps > ${MAX_GAP + 1}s between prompt/tool/answer inside a scene shortened to ${MAX_GAP}s`, rawSeconds: rawFull, editedSeconds: rawSec, removedSeconds: rawFull - rawSec, cuts }, null, 2)}\n`,
);
writeFileSync(join(dir, "concat.txt"), ["title.mp4", "payg-demo-live-edited.mp4", "closing.mp4"].map((f) => `file '${f}'`).join("\n"));
const final = join(dir, "payg-demo-review.mp4");
ff(["-f", "concat", "-safe", "0", "-i", join(dir, "concat.txt"), "-c", "copy", final]);

// Captions: each scene's lines run from its prompt (or operator action) to the next scene.
const startOf = (scene: string) => {
  const e = run.events.find((x: any) => x.scene === scene && (x.kind === "op" || x.kind === "prompt"));
  return TITLE_SEC + mapT(e.t);
};
const scenes = Object.keys(NARRATION).filter((k) => k !== "title" && k !== "closing");
const blocks: [number, number, string][] = [];
const spread = (from: number, to: number, lines: string[]) => {
  const step = (to - from) / lines.length;
  for (const [i, l] of lines.entries()) blocks.push([from + i * step, from + (i + 1) * step - 0.2, l]);
};
spread(0.3, TITLE_SEC, NARRATION.title);
for (const [i, s] of scenes.entries())
  spread(startOf(s), i + 1 < scenes.length ? startOf(scenes[i + 1]) : TITLE_SEC + rawSec, NARRATION[s]);
spread(TITLE_SEC + rawSec + 0.3, TITLE_SEC + rawSec + CLOSE_SEC, NARRATION.closing);
const ts = (t: number) => {
  const ms = Math.round(t * 1000);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
writeFileSync(join(dir, "payg-demo-captions.en.srt"), blocks.map(([a, b, l], i) => `${i + 1}\n${ts(a)} --> ${ts(b)}\n${l}\n`).join("\n"));
process.stdout.write(
  `${JSON.stringify({ event: "demo_video_post.done", final, seconds: TITLE_SEC + rawSec + CLOSE_SEC, captions: blocks.length })}\n`,
);
