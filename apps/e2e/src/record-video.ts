// `npm run demo:video` (Task 013): record the 3-minute product video. A real Claude Code session
// drives PAYG through the payg-rentals plugin while the real dashboard runs beside it. Both panels
// are recorded live and placed side by side at 1920×1080. Cuts only remove waiting time; nothing is
// re-ordered or spliced from another run.
//
// Sequence (verified by Task 012): discover → reserve + activate → MOCK payment evidence → start the
// livestream → [operator] stop the livestream provider → UNKNOWN / PARTIAL → [operator] restore it →
// LIVE / COMPLETE → release → every layer ENDED, every release obligation done.
// After each turn, the dashboard API is read as ground truth, and the run fails if the state is
// not the one the scene claims.
//
// DATA NOTICE: the conversation is sent to Anthropic (Claude Code). PAYG data is MOCK and stays on
// 127.0.0.1. Runs only with PAYG_RECORD_REAL_AGENTS=1. MOCK settlement: nothing touches a blockchain.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { chromium, type Page } from "playwright";
import { PLUGIN_ROOT } from "./integration-check.ts";
import { startPayg } from "./payg.ts";
import { scanArtifact } from "./secret-scan.ts";
import { customerSecrets } from "./storyline.ts";
import { ROOT } from "./topology.ts";

if (process.env.PAYG_RECORD_REAL_AGENTS !== "1") {
  process.stderr.write("demo:video records a real Claude Code session (sent to Anthropic). Set PAYG_RECORD_REAL_AGENTS=1.\n");
  process.exit(2);
}
const OUT = process.env.DEMO_OUT_DIR ?? join(ROOT, "docs/demo/video");
const TOOL_PREFIX = "mcp__plugin_payg-rentals_payg-rental__";
const TOOLS = [
  "list_resources",
  "get_resource",
  "list_rentals",
  "get_rental",
  "get_composition",
  "get_payment_evidence",
  "get_policy",
  "reserve_resource",
  "activate_rental",
  "operate_device",
  "release_rental",
];
const SHORT = " Answer in at most 6 short lines.";

type Op = "kill" | "restore";
const SCENES: { id: string; op?: Op; prompt: string }[] = [
  { id: "1-discover", prompt: `What can I rent with PAYG?${SHORT}` },
  {
    id: "2-rent",
    prompt: `Rent the media campaign (campaign-01). I confirm the MOCK payment: reserve it and activate it now, then tell me what I got and how many providers are involved.${SHORT}`,
  },
  { id: "3-evidence", prompt: `Show me the payment evidence for this rental.${SHORT}` },
  { id: "4-livestream", prompt: `Start the livestream.${SHORT}` },
  {
    id: "5-outage",
    op: "kill",
    prompt: `Something seems wrong with the livestream. What's my status, and which parts can PAYG not confirm?${SHORT}`,
  },
  { id: "6-recovered", op: "restore", prompt: `The livestream provider is back. Check again: is every part live and complete?${SHORT}` },
  { id: "7-release", prompt: `I'm done. Release everything and confirm that every provider underneath released.${SHORT}` },
];

const t0 = { ms: 0 };
const now = () => (Date.now() - t0.ms) / 1000;
const events: { t: number; scene?: string; kind: string; detail?: string }[] = [];
const ev = (kind: string, scene?: string, detail?: string) => events.push({ t: Math.round(now() * 10) / 10, scene, kind, detail });
const walk = (n: any, out: any[] = []) => {
  out.push(n);
  for (const c of n.children ?? []) walk(c, out);
  return out;
};

const CONVO_HTML = `<!doctype html><html><head><style>
body{margin:0;background:#0d1117;color:#e6edf3;font:22px/1.45 ui-monospace,Menlo,monospace;height:1080px;display:flex;flex-direction:column}
header{padding:18px 26px;background:#161b22;border-bottom:2px solid #30363d}
header .t{font-size:26px;font-weight:700}header .s{color:#8b949e;font-size:18px}
.mock{display:inline-block;background:#9e6a03;color:#fff;font-weight:700;padding:2px 10px;border-radius:6px;font-size:18px;margin-left:10px}
#log{flex:1;overflow:hidden;padding:16px 26px;display:flex;flex-direction:column;justify-content:flex-end}
.u{color:#79c0ff;margin:14px 0 6px}.u::before{content:"you › ";color:#8b949e}
.tool{color:#8b949e;font-size:18px}.tool.ok::after{content:"  ✓";color:#3fb950}.tool.err::after{content:"  ✗";color:#f85149}.tool.err::after{content:"  ✗";color:#f85149}
.a{white-space:pre-wrap;margin:6px 0 10px}.a b{color:#ffa657}.a code{color:#d2a8ff}
.op{background:#3d1d00;color:#ffa657;padding:8px 12px;border-radius:6px;margin:12px 0;font-weight:700}
.op.ok{background:#0f2d16;color:#3fb950}.w{color:#8b949e;font-style:italic}
</style></head><body><header><div class="t">Claude Code × PAYG <span class="mock">MOCK settlement · no blockchain</span></div>
<div class="s">Renting is a lifecycle, not a payment. Real agent, real local provider processes, simulated payments.</div></header><div id="log"></div></body></html>`;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const md = (s: string) =>
  esc(s.trim())
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/^#+\s*/gm, "")
    .replace(/^\s*[-*]\s+/gm, "• ");
const add = (page: Page, cls: string, html: string, id?: string) =>
  page.evaluate(
    ([c, h, i]) => {
      const d = (globalThis as any).document.createElement("div");
      d.className = c;
      d.innerHTML = h;
      if (i) d.id = i;
      const log = (globalThis as any).document.getElementById("log")!;
      log.appendChild(d);
      while (log.scrollHeight > log.clientHeight && log.children.length > 1) log.removeChild(log.firstChild!);
    },
    [cls, html, id ?? ""] as const,
  );
const setCls = (page: Page, id: string, cls: string) =>
  page.evaluate(([i, c]) => (globalThis as any).document.getElementById(i)?.classList.add(c), [id, cls] as const);
const remove = (page: Page, id: string) => page.evaluate((i) => (globalThis as any).document.getElementById(i)?.remove(), id);

interface Call {
  tool: string;
  args: unknown;
  ok: boolean | null;
  code?: string;
  note?: string;
}
/** The previous turn's MCP server must have exited (it holds the profile's store lock) before the next turn starts. */
async function previousMcpGone() {
  for (let i = 0; i < 100; i++) {
    const r = spawnSync("pgrep", ["-f", "rental-mcp/src/main"], { encoding: "utf8" });
    if (!r.stdout.trim()) return;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error("previous MCP server still running after 10 s");
}
async function claudeTurn(cwd: string, prompt: string, session: string | null, page: Page, scene: string) {
  await previousMcpGone();
  const args = [
    "-p",
    prompt,
    "--plugin-dir",
    PLUGIN_ROOT,
    "--output-format",
    "stream-json",
    "--verbose",
    "--allowedTools",
    ...TOOLS.map((t) => TOOL_PREFIX + t),
    "Skill",
    ...(session ? ["--resume", session] : []),
  ];
  const child = spawn("claude", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  const calls = new Map<string, Call>();
  let answer = "";
  let sid = session ?? "";
  let n = 0;
  for await (const line of createInterface({ input: child.stdout })) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.session_id) sid = m.session_id;
    if (m.type === "assistant")
      for (const b of m.message.content)
        if (b.type === "tool_use" && String(b.name).startsWith(TOOL_PREFIX)) {
          const tool = String(b.name).slice(TOOL_PREFIX.length);
          calls.set(b.id, { tool, args: b.input, ok: null });
          const argStr = tool === "operate_device" ? `(${(b.input as any).operation})` : "";
          await add(page, "tool", `⚙ ${tool}${esc(argStr)}`, `c${scene}-${n++}`);
          (calls.get(b.id) as any).el = `c${scene}-${n - 1}`;
          ev("tool", scene, tool + argStr);
        }
    if (m.type === "user" && Array.isArray(m.message?.content))
      for (const b of m.message.content) {
        const c = b.type === "tool_result" ? (calls.get(b.tool_use_id) as any) : undefined;
        if (!c) continue;
        const text = Array.isArray(b.content) ? b.content.map((x: any) => x.text ?? "").join("") : String(b.content ?? "");
        try {
          const e = JSON.parse(text);
          c.ok = e.ok ?? null;
          if (e.code) c.code = e.code;
        } catch {
          // Not a PAYG envelope (e.g. a client-side tool error). Keep a short note; never shown as success.
          c.note = text.slice(0, 200);
        }
        if (c.ok !== null) await setCls(page, c.el, c.ok ? "ok" : "err");
      }
    if (m.type === "result") answer = m.result ?? "";
  }
  const code: number = await new Promise((r) => (child.exitCode !== null ? r(child.exitCode) : child.on("exit", (c) => r(c ?? 1))));
  assert.equal(code, 0, `claude exited ${code}`);
  return { calls: [...calls.values()].map(({ el, ...c }: any) => c as Call), answer, session: sid };
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), "payg-video-"));
  const cwd = mkdtempSync(join(tmpdir(), "payg-video-cwd-"));
  const problems: string[] = [];
  const scenes: any[] = [];
  let payg: Awaited<ReturnType<typeof startPayg>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    payg = await startPayg({ dashboardPort: 0 });
    const p = payg;
    const secrets = customerSecrets(p.profiles.demo.home);
    const victim = p.t.topo.drills.componentUnavailable.providerId;
    const dash = p.dashboard.url.replace(/\/$/, "");
    browser = await chromium.launch({ headless: true });
    const size = { width: 960, height: 1080 };
    const mk = async (dir: string) => {
      const ctx = await browser!.newContext({ viewport: size, recordVideo: { dir: join(work, dir), size } });
      await ctx.route("**/*", (r) => {
        const u = new URL(r.request().url());
        return u.protocol === "about:" || u.hostname === "127.0.0.1" ? r.continue() : r.abort();
      });
      return { ctx, page: await ctx.newPage() };
    };
    const convo = await mk("convo");
    const board = await mk("board");
    t0.ms = Date.now();
    await convo.page.setContent(CONVO_HTML);
    await board.page.goto(p.dashboard.url);
    ev("start");
    const truth = async () => {
      const list = (await (await fetch(`${dash}/api/rentals`)).json()) as any;
      const newest = list.ok ? list.data.items[0] : undefined;
      return newest ? ((await (await fetch(`${dash}/api/rentals/${newest.rentalId}/composition`)).json()) as any).data : null;
    };
    const showTree = async () => {
      await board.page.click('[data-testid="refresh"]').catch(() => {});
      await board.page.waitForTimeout(800);
      if (!(await board.page.locator('[data-testid="tree"]').count())) {
        const link = board.page.locator('[data-testid="rental-link"]').first();
        if (await link.count()) await link.click();
      }
      await board.page
        .locator('[data-testid="tree"]')
        .waitFor({ timeout: 8000 })
        .catch(() => {});
    };
    let session: string | null = null;
    let activatedAt = 0;
    for (const s of SCENES) {
      if (s.op === "kill") {
        await add(convo.page, "op", "[operator] Stopping the livestream provider (simulated outage)");
        ev("op", s.id, "kill");
        await p.t.killPrimitive(victim);
      }
      if (s.op === "restore") {
        await add(convo.page, "op ok", "[operator] Restarting the livestream provider");
        ev("op", s.id, "restore");
        await p.t.restorePrimitive(victim);
      }
      await add(convo.page, "u", esc(s.prompt.replace(SHORT, "")));
      ev("prompt", s.id);
      await add(convo.page, "w", "Claude is working…", "wait");
      const r = await claudeTurn(cwd, s.prompt, session, convo.page, s.id);
      session = r.session;
      await remove(convo.page, "wait");
      await add(convo.page, "a", md(r.answer));
      ev("answer", s.id, String(r.answer.length));
      await showTree();
      const tr = await truth();
      const nodes = tr ? walk(tr.root) : [];
      const st = nodes.map((n) => `${n.path || "(root)"}:${n.rentalStatus}/${n.freshness}`);
      const fail = (m: string) => problems.push(`${s.id}: ${m}`);
      const money = /\b\d+(\.\d+)?\s*(USDC|units?)\b|\bpaid\b|\bsettle/i.test(r.answer);
      if (money && !/MOCK|simulated/i.test(r.answer)) fail("money mentioned without MOCK");
      // Amounts must be converted from base units (0.2 USDC), never shown raw or as "ASA units".
      if (/ASA units|\b200000\b|0\.200000/i.test(r.answer)) fail("amount shown in base units or as 'ASA units'");
      if (/\b0\.2\b/.test(r.answer) && !/0\.2 USDC/.test(r.answer)) fail("amount without its verified denomination (USDC)");
      if (s.id === "2-rent") {
        activatedAt = Date.now();
        if (!(nodes.length === 6 && nodes.every((n) => n.rentalStatus === "ACTIVE"))) fail(`not all ACTIVE: ${st}`);
        if (!/\b6\b/.test(r.answer)) fail("provider count not stated");
      }
      if (s.id === "3-evidence" && !r.calls.some((c) => c.tool === "get_payment_evidence" && c.ok)) fail("no evidence call");
      if (
        s.id === "4-livestream" &&
        !r.calls.some((c) => c.tool === "operate_device" && (c.args as any)?.operation === "event/livestream/start_stream" && c.ok)
      )
        fail("livestream not started via event/livestream/start_stream");
      if (s.id === "5-outage") {
        const ls = nodes.find((n) => n.role === "livestream");
        if (!(tr?.root.completeness === "PARTIAL" && ls && ls.freshness !== "LIVE" && ls.rentalStatus !== "ACTIVE"))
          fail(`not PARTIAL/UNKNOWN: ${st}`);
        if (!/PARTIAL|UNKNOWN|STALE/i.test(r.answer)) fail("answer does not name the uncertain state");
      }
      if (
        s.id === "6-recovered" &&
        !(tr?.root.completeness === "COMPLETE" && nodes.every((n) => n.freshness === "LIVE" && n.rentalStatus === "ACTIVE"))
      )
        fail(`not LIVE/COMPLETE/ACTIVE: ${st}`);
      if (s.id === "7-release") {
        // Wait for the dashboard to show the final state (release propagates downward).
        let ok = false;
        for (let i = 0; i < 30 && !ok; i++) {
          const t = await truth();
          const ns = t ? walk(t.root) : [];
          ok =
            ns.length === 6 &&
            ns.every((n) => n.rentalStatus === "ENDED" && n.freshness === "LIVE") &&
            ns.every((n) => n.releaseObligations.every((o: any) => o.state === "done" || o.state === "none"));
          if (!ok) await new Promise((res) => setTimeout(res, 1000));
        }
        await showTree();
        if (!ok) fail(`not every layer ENDED with obligations done: ${st}`);
        if (!r.calls.some((c) => c.tool === "release_rental" && c.ok)) fail("release_rental not called ok");
        if ((Date.now() - activatedAt) / 1000 > 175) fail("release came after the 180 s rental period");
      }
      ev("verified", s.id);
      await board.page.waitForTimeout(7000); // reading time for the viewer (real waiting, not an edit)
      scenes.push({
        id: s.id,
        op: s.op ?? null,
        prompt: s.prompt,
        toolCalls: r.calls,
        answer: r.answer,
        dashboardState: st,
        completeness: tr?.root.completeness ?? null,
      });
      process.stdout.write(`${JSON.stringify({ event: "demo_video.scene", id: s.id, tools: r.calls.map((c) => c.tool) })}\n`);
    }
    await board.page.waitForTimeout(4000);
    ev("end");
    const vc = convo.page.video()!;
    const vb = board.page.video()!;
    await convo.ctx.close();
    await board.ctx.close();
    const raw = join(OUT, "payg-demo-raw.mp4");
    execFileSync("ffmpeg", [
      "-y",
      "-loglevel",
      "error",
      "-i",
      await vc.path(),
      "-i",
      await vb.path(),
      "-filter_complex",
      "[0:v][1:v]hstack=inputs=2,fps=30,format=yuv420p[v]",
      "-map",
      "[v]",
      "-c:v",
      "libx264",
      "-crf",
      "18",
      raw,
    ]);
    const record = {
      notice:
        "MOCK settlement, 127.0.0.1 only. Real Claude Code session (sent to Anthropic); real local PAYG processes. Nothing was sent to a blockchain.",
      recordedAt: new Date().toISOString(),
      problems,
      events,
      scenes,
    };
    let text = JSON.stringify(record, null, 2).replaceAll(cwd, "<cwd>").replaceAll(work, "<work>").replaceAll(ROOT, "<repo>");
    for (const sec of secrets) if (sec && text.includes(sec)) problems.push("secret in record");
    const scan = scanArtifact(text);
    if (scan.length) problems.push(`scan: ${scan.join(", ")}`);
    text = JSON.stringify({ ...record, problems }, null, 2)
      .replaceAll(cwd, "<cwd>")
      .replaceAll(work, "<work>")
      .replaceAll(ROOT, "<repo>");
    writeFileSync(join(OUT, "payg-demo-run.json"), `${text}\n`);
    process.stdout.write(`${JSON.stringify({ event: problems.length ? "demo_video.problems" : "demo_video.pass", problems, raw })}\n`);
    if (problems.length) process.exitCode = 1;
  } finally {
    await browser?.close().catch(() => {});
    await payg?.stop();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
}
await main();
