// `npm run demo:agent` (Task 011 Phase 1C, gate C6b): record one real Claude Code session and one
// real Codex session that rent, inspect, use and release a composite rental through the
// payg-rentals plugin, with a dashboard screenshot after each step.
//
// DATA NOTICE: the conversation (prompts, tool results, answers) is sent to the model providers,
// Anthropic (Claude Code) and OpenAI (Codex). PAYG itself still talks to 127.0.0.1 only, the data
// is MOCK, and the recorded files are scrubbed of local paths and scanned for secrets. Therefore this
// only runs with PAYG_RECORD_REAL_AGENTS=1.
//
// Claude Code loads the plugin for the session only (--plugin-dir). Codex has no per-session plugin
// flag, so the plugin is installed into the user's Codex config for the recording and removed
// afterwards (only if it was not installed before). Tools are pre-approved on the command line for
// this non-interactive recording; in normal use each client asks the user. Neither approval is a
// payment control: the spending policy and the guarded signer inside PAYG decide.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { PLUGIN_ROOT } from "./integration-check.ts";
import { startPayg } from "./payg.ts";
import { scanArtifact } from "./secret-scan.ts";
import { customerSecrets } from "./storyline.ts";
import { ROOT, until } from "./topology.ts";

if (process.env.PAYG_RECORD_REAL_AGENTS !== "1") {
  process.stderr.write(
    "demo:agent records real Claude Code and Codex sessions: the conversation is sent to Anthropic and OpenAI.\n" +
      "PAYG data is MOCK and stays on 127.0.0.1. Set PAYG_RECORD_REAL_AGENTS=1 to run it.\n",
  );
  process.exit(2);
}

const OUT = process.env.DEMO_OUT_DIR ?? join(ROOT, "docs/demo/agent");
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

// payg:up holds the reservation for 120 s and the rental lasts 180 s. The user confirms in the same
// message that asks for the rental, and the release comes before the outage drill, so the whole
// lifecycle fits inside the rental even when each turn takes a minute.
const TURNS: { id: string; prompt: string; before?: "kill" | "restore"; shot: boolean }[] = [
  { id: "1-catalog", prompt: "What can I rent with PAYG, and what am I renting right now?", shot: true },
  {
    id: "2-rent",
    prompt: "Rent the media campaign (campaign-01) for 3 minutes. I confirm the MOCK payment: reserve it and activate it right away.",
    shot: true,
  },
  {
    id: "3-explain-and-use",
    prompt:
      "What is inside my rental? Which independent providers are involved, is every part acquired, and have I paid? Is the payment confirmed? Then start the livestream.",
    shot: true,
  },
  { id: "4-release", prompt: "I'm done. Release the rental and check that everything underneath was released too.", shot: true },
  {
    id: "5-outage",
    prompt: "The livestream provider seems to be down now. What does PAYG show for my rental, and which parts can it not confirm?",
    before: "kill",
    shot: true,
  },
];

interface ToolCall {
  tool: string;
  args: unknown;
  ok: boolean | null;
  code?: string;
  /** Raw tool result text; used for the checks, never written to the recording. */
  raw?: string;
}
interface Turn {
  id: string;
  prompt: string;
  toolCalls: ToolCall[];
  answer: string;
  checks?: TurnChecks;
  seconds?: number;
  screenshot?: string;
}

const summarize = (text: string): { ok: boolean | null; code?: string } => {
  try {
    const e = JSON.parse(text);
    return { ok: e.ok ?? null, ...(e.code ? { code: e.code } : {}) };
  } catch {
    return { ok: null };
  }
};

function claudeTurn(cwd: string, prompt: string, session: string | null): { turn: Omit<Turn, "id" | "prompt">; session: string } {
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
  const r = spawnSync("claude", args, { cwd, encoding: "utf8", timeout: 300_000, stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(r.status, 0, `claude exited ${r.status}: ${r.stderr.slice(0, 500)}`);
  const calls = new Map<string, ToolCall>();
  let answer = "";
  let sid = session ?? "";
  for (const line of r.stdout.split("\n")) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.session_id) sid = m.session_id;
    if (m.type === "assistant")
      for (const b of m.message.content)
        if (b.type === "tool_use" && String(b.name).startsWith(TOOL_PREFIX))
          calls.set(b.id, { tool: String(b.name).slice(TOOL_PREFIX.length), args: b.input, ok: null });
    if (m.type === "user" && Array.isArray(m.message?.content))
      for (const b of m.message.content) {
        const c = b.type === "tool_result" ? calls.get(b.tool_use_id) : undefined;
        if (!c) continue;
        const text = Array.isArray(b.content) ? b.content.map((x: any) => x.text ?? "").join("") : String(b.content ?? "");
        Object.assign(c, summarize(text), { raw: text });
      }
    if (m.type === "result") answer = m.result ?? "";
  }
  return { turn: { toolCalls: [...calls.values()], answer }, session: sid };
}

function codexTurn(cwd: string, prompt: string, thread: string | null): { turn: Omit<Turn, "id" | "prompt">; session: string } {
  // Codex's own automatic reviewer (the setting behind `codex exec --approve-for-me`) answers the
  // tool-approval prompts of this non-interactive recording; by default codex exec refuses every
  // tool that needs approval. Set with -c so that resumed turns get it too.
  const common = ["--skip-git-repo-check", "--json", "-c", 'approvals_reviewer="auto_review"', "-c", 'approval_policy="on-request"'];
  const args = thread ? ["exec", "resume", ...common, thread, prompt] : ["exec", ...common, prompt];
  const r = spawnSync("codex", args, { cwd, encoding: "utf8", timeout: 300_000, stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(r.status, 0, `codex exited ${r.status}: ${r.stderr.slice(0, 500)}`);
  const calls: ToolCall[] = [];
  const answers: string[] = [];
  let tid = thread ?? "";
  for (const line of r.stdout.split("\n")) {
    if (!line.trim()) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === "thread.started") tid = e.thread_id;
    const it = e.item;
    if (e.type !== "item.completed" || !it) continue;
    if (it.type === "mcp_tool_call" && it.server === "payg-rental") {
      const text = (it.result?.content ?? []).map((x: any) => x.text ?? "").join("");
      calls.push({ tool: it.tool, args: it.arguments, ...summarize(text), raw: text });
    }
    if (it.type === "agent_message") answers.push(it.text);
  }
  return { turn: { toolCalls: calls, answer: answers.at(-1) ?? "" }, session: tid };
}

/** Whether a payg-local marketplace is already configured (other, unrelated marketplaces may fail to load). */
const codexHasPlugin = () => {
  const r = spawnSync("codex", ["plugin", "marketplace", "list"], { encoding: "utf8" });
  return /payg-local/.test(`${r.stdout}${r.stderr}`);
};

const scrub = (s: string) =>
  s
    .replaceAll(ROOT, "<repo>")
    .replaceAll(homedir(), "~")
    .replaceAll(tmpdir(), "<tmp>")
    .replace(/\/private\/tmp\/[^\s"'`)]+/g, "<tmp-path>")
    .replace(/\/Users\/[^/\s"'`)]+/g, "~");

interface TurnChecks {
  /** The agent's last get_composition equals the dashboard's composition read right after the turn. */
  dashboardConsistent: boolean | "n/a";
  /** Provider counts in the answer match the tree (total, composite, independent/primitive). */
  providerCounts: { claimed: string[]; ok: boolean };
  /** Every operate_device call used an authorized path (listed by the resource) and succeeded. */
  operations: { paths: string[]; ok: boolean };
  /** Money is only mentioned together with MOCK. */
  mockDisclosed: boolean;
  problems: string[];
}

const parse = (raw?: string) => {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};
const callByTool = (turn: Turn, tool: string) => [...turn.toolCalls].reverse().find((c) => c.tool === tool && c.ok)?.raw;
/** Every operation path any listed resource authorizes (list_resources items or one get_resource). */
const operationsOf = (data: any): string[] => {
  const items = Array.isArray(data)
    ? data
    : Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.resources)
        ? data.resources
        : data
          ? [data]
          : [];
  return items.flatMap((r: any) => (Array.isArray(r?.operations) ? r.operations : []));
};
/** The catalog as the customer's MCP reports it, read once through the launcher-free provider API. */
async function resourcesOf(p: Awaited<ReturnType<typeof startPayg>>) {
  const r = await fetch(`${p.profiles.demo.providerUrl.replace(/\/$/, "")}/resources`);
  return r.ok ? await r.json() : null;
}
const walkTree = (n: any, out: any[] = []) => {
  out.push(n);
  for (const c of n.children ?? []) walkTree(c, out);
  return out;
};
/** The fields a person reads on the dashboard and in the answer, per node. */
const shape = (root: any) =>
  walkTree(root).map((n) => `${n.path || "(root)"}|${n.kind}|${n.acquisition}|${n.rentalStatus}|${n.freshness}|${n.completeness}`);
const WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 };

function checkTurn(turn: Turn, truth: any | null, operations: string[]): TurnChecks {
  const problems: string[] = [];
  // Dashboard consistency (same rental, same moment as far as two reads allow).
  const lastComp = [...turn.toolCalls].reverse().find((c) => c.tool === "get_composition" && c.ok)?.raw;
  let dashboardConsistent: boolean | "n/a" = "n/a";
  const agentComp = parse(lastComp)?.data;
  if (agentComp && truth && agentComp.rentalId === truth.rentalId) {
    dashboardConsistent = JSON.stringify(shape(agentComp.root)) === JSON.stringify(shape(truth.root));
    if (!dashboardConsistent) problems.push("agent's composition differs from the dashboard");
  }
  // Provider counts.
  const claimed: string[] = [];
  if (truth) {
    const nodes = walkTree(truth.root);
    const ids = new Set(nodes.map((n) => n.providerId).filter(Boolean));
    const composite = new Set(
      nodes
        .filter((n) => n.kind === "composite")
        .map((n) => n.providerId)
        .filter(Boolean),
    ).size;
    const primitive = new Set(
      nodes
        .filter((n) => n.kind === "primitive")
        .map((n) => n.providerId)
        .filter(Boolean),
    ).size;
    // summary.providers (which the agent is told to quote) must agree with the nodes, recounted here.
    const sp = truth.summary?.providers;
    if (sp && (sp.total !== ids.size || sp.composite !== composite || sp.primitive !== primitive))
      problems.push("summary.providers disagrees with the tree");
    const re =
      /\b(\d+|one|two|three|four|five|six|seven|eight)\s+(?:\*\*)?(distinct\s+|different\s+|independent\s+|primitive\s+|independent primitive\s+|composite\s+)?(?:\*\*)?(providers?|composites?|composite packages?|packages?)\b/gi;
    for (const m of turn.answer.matchAll(re)) {
      const n = /\d/.test(m[1]) ? Number(m[1]) : WORDS[m[1].toLowerCase()];
      const q = (m[2] ?? "").trim().toLowerCase();
      const noun = m[3].toLowerCase();
      const expected =
        noun.startsWith("composite") || noun.startsWith("package") || q === "composite"
          ? composite
          : q.includes("independent") || q.includes("primitive")
            ? primitive
            : ids.size;
      claimed.push(`${m[0]} (expected ${expected})`);
      if (n !== expected) problems.push(`count "${m[0]}" but the tree has ${expected}`);
    }
  }
  // Operations.
  const ops = turn.toolCalls.filter((c) => c.tool === "operate_device");
  const paths = ops.map((c) => String((c.args as any)?.operation));
  const opsOk = ops.every((c, i) => c.ok === true && operations.includes(paths[i]));
  if (!opsOk) problems.push(`operation not authorized or failed: ${paths.join(", ")}`);
  // MOCK disclosure.
  // "No refund" mentions no money; any other payment word, price or amount must come with MOCK.
  const money = /\b(paid|payment|price|cost|costs|settled|settlement|refund(?:ed)?)\b|\b0\.2\b|200,?000/i.test(
    turn.answer.replace(/\bno refund\b[^.\n]*/gi, ""),
  );
  const mockDisclosed = !money || /MOCK|simulated/i.test(turn.answer);
  if (!mockDisclosed) problems.push("mentions money without MOCK");
  return {
    dashboardConsistent,
    providerCounts: { claimed, ok: !problems.some((p) => p.startsWith("count")) },
    operations: { paths, ok: opsOk },
    mockDisclosed,
    problems,
  };
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const installedCodex = !codexHasPlugin();
  const cwd = mkdtempSync(join(tmpdir(), "payg-agent-cwd-"));
  const sessions: Record<string, Turn[]> = {};
  let payg: Awaited<ReturnType<typeof startPayg>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  let secrets: string[] = [];
  try {
    payg = await startPayg({ dashboardPort: 0 });
    secrets = customerSecrets(payg.profiles.demo.home);
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    await ctx.route("**/*", (route) => (new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort()));
    const page = await ctx.newPage();
    await page.goto(payg.dashboard.url);
    if (installedCodex) {
      execFileSync("codex", ["plugin", "marketplace", "add", ROOT], { stdio: "ignore" });
      execFileSync("codex", ["plugin", "add", "payg-rentals@payg-local"], { stdio: "ignore" });
    }
    const p = payg;
    const victim = p.t.topo.drills.componentUnavailable.providerId;
    for (const client of ["claude-code", "codex"] as const) {
      const turns: Turn[] = [];
      let session: string | null = null;
      let authorizedOps: string[] = operationsOf(await resourcesOf(p));
      for (const t of TURNS) {
        if (t.before === "kill") await p.t.killPrimitive(victim);
        if (t.before === "restore") await p.t.restorePrimitive(victim);
        const started = Date.now();
        const r: { turn: Omit<Turn, "id" | "prompt">; session: string } =
          client === "claude-code" ? claudeTurn(cwd, t.prompt, session) : codexTurn(cwd, t.prompt, session);
        session = r.session;
        const turn: Turn = { id: t.id, prompt: t.prompt, ...r.turn, seconds: Math.round((Date.now() - started) / 1000) };
        // Ground truth for the checks: the dashboard's own view of the newest rental, read right now.
        const dash = p.dashboard.url.replace(/\/$/, "");
        const list = (await (await fetch(`${dash}/api/rentals`)).json()) as any;
        const newest = list.ok ? list.data.items[0] : undefined;
        const truth = newest ? ((await (await fetch(`${dash}/api/rentals/${newest.rentalId}/composition`)).json()) as any).data : null;
        const res = parse(callByTool(turn, "list_resources") ?? callByTool(turn, "get_resource"));
        if (res) authorizedOps = operationsOf(res.data);
        turn.checks = checkTurn(turn, truth, authorizedOps);
        if (t.shot) {
          // Show the newest rental's tree (the list is sorted newest first), as a user would.
          await page.click('[data-testid="refresh"]').catch(() => {});
          await page.waitForTimeout(1500);
          const link = page.locator('[data-testid="rental-link"]').first();
          if (await link.count()) {
            await link.click();
            await page
              .locator('[data-testid="tree"]')
              .waitFor({ timeout: 10_000 })
              .catch(() => {});
            await page.waitForTimeout(1000);
          }
          turn.screenshot = `${client}-${t.id}.png`;
          await page.screenshot({ path: join(OUT, turn.screenshot), fullPage: true });
        }
        turns.push(turn);
        process.stdout.write(
          `${JSON.stringify({ event: "demo_agent.turn", client, id: t.id, tools: turn.toolCalls.map((c) => c.tool) })}\n`,
        );
      }
      sessions[client] = turns;
      await p.t.restorePrimitive(victim);
      // The next client starts from a free resource: wait until no rental is active or pending.
      await until(
        "previous rental released",
        async () => {
          const r = (await (await fetch(`${p.dashboard.url.replace(/\/$/, "")}/api/rentals`)).json()) as any;
          return r.ok && r.data.items.every((i: any) => i.category !== "active" && i.category !== "pending") ? true : null;
        },
        60_000,
      );
    }
  } finally {
    if (installedCodex) {
      spawnSync("codex", ["plugin", "remove", "payg-rentals@payg-local"], { stdio: "ignore" });
      spawnSync("codex", ["plugin", "marketplace", "remove", "payg-local"], { stdio: "ignore" });
    }
    await browser?.close().catch(() => {});
    await payg?.stop().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
  }

  // Raw tool results were only needed for the checks; the recording keeps ids, states and codes.
  for (const turns of Object.values(sessions)) for (const t of turns) for (const c of t.toolCalls) delete c.raw;
  const problems = Object.entries(sessions).flatMap(([client, turns]) =>
    turns.flatMap((t) => (t.checks?.problems ?? []).map((x) => `${client} ${t.id}: ${x}`)),
  );
  const record = {
    notice:
      "Recorded real sessions. The conversation was sent to Anthropic (Claude Code) and OpenAI (Codex). " +
      "PAYG ran in MOCK mode on 127.0.0.1: payments are simulated, nothing was sent to a blockchain.",
    recordedAt: new Date().toISOString(),
    plugin: "payg-rentals@payg-local",
    approvals:
      "tools pre-approved on the command line for this non-interactive recording; payment decisions stay with PAYG's policy and guarded signer",
    checks:
      "per turn: dashboardConsistent (the agent's last get_composition equals the dashboard read right after the turn), provider counts vs the tree, operate_device paths authorized and successful, MOCK named whenever money is mentioned",
    problems,
    sessions,
  };
  const json = scrub(JSON.stringify(record, null, 2));
  for (const s of secrets) assert.ok(!json.includes(s), "recording contains a renter secret");
  assert.deepEqual(scanArtifact(json), [], "secret scan of the recording");
  writeFileSync(join(OUT, "p1c-agent-sessions.json"), `${json}\n`);
  const md = [
    "# PAYG with real AI agents — recorded sessions (MOCK)",
    "",
    `> ${record.notice}`,
    "",
    ...Object.entries(sessions).flatMap(([client, turns]) => [
      `## ${client === "claude-code" ? "Claude Code" : "Codex"}`,
      "",
      ...turns.flatMap((t) => [
        `### ${t.id}`,
        "",
        `**User:** ${t.prompt}`,
        "",
        `**PAYG tools:** ${t.toolCalls.length ? t.toolCalls.map((c) => `\`${c.tool}\`${c.ok === false ? ` (${c.code ?? "error"})` : ""}`).join(" → ") : "none"}`,
        "",
        "**Agent:**",
        "",
        ...scrub(t.answer)
          .split("\n")
          .map((l) => (l ? `> ${l}` : ">")),
        "",
        `**Checks:** dashboard ${t.checks?.dashboardConsistent === "n/a" ? "n/a (no tree read)" : t.checks?.dashboardConsistent ? "consistent" : "DIFFERENT"} · counts ${t.checks?.providerCounts.claimed.length ? (t.checks.providerCounts.ok ? "correct" : "WRONG") : "none stated"} · operations ${t.checks?.operations.paths.length ? (t.checks.operations.ok ? t.checks.operations.paths.join(", ") : "FAILED") : "none"} · MOCK ${t.checks?.mockDisclosed ? "ok" : "MISSING"}`,
        "",
        ...(t.screenshot ? [`![dashboard after ${t.id}](${t.screenshot})`, ""] : []),
      ]),
    ]),
  ].join("\n");
  assert.deepEqual(scanArtifact(md), [], "secret scan of the markdown");
  writeFileSync(join(OUT, "README.md"), md);
  process.stdout.write(`${JSON.stringify({ event: "demo_agent.done", out: scrub(OUT), problems })}\n`);
  if (problems.length) process.exitCode = 1;
}

await main();
