// Task 011 Phase 1C gates C1–C5 on the real local topology (MOCK, 127.0.0.1 only).
//
// The MCP server is started exactly the way each client starts it: the command, arguments, working
// directory and environment pass-through are read from the plugin's own config files
// (integrations/payg-rentals/.mcp.json for Claude Code, .codex-mcp.json for Codex), with an
// empty temporary HOME that holds nothing but the profiles written by payg:up. The client side is
// the official MCP SDK client over stdio: it proves the integration and the data, not a model's
// wording (the recorded real-client sessions are separate, see docs/integrations/README.md).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { osEnvironment } from "./os-inspect.ts";
import { AGENT_HOLDS, type Payg, profileDir, startPayg } from "./payg.ts";
import { scanArtifact } from "./secret-scan.ts";
import { assertNoSecrets, type Customer, call, customerSecrets, type Envelope, journal, signedCount, Transcript } from "./storyline.ts";
import { ROOT, until } from "./topology.ts";
import { sideEffectCounters } from "./visibility.ts";

export const PLUGIN_ROOT = join(ROOT, "integrations/payg-rentals");
export type ClientKind = "claude-code" | "codex";
/** Claude Code expands this variable in a plugin's .mcp.json. */
const PLUGIN_ROOT_VAR = ["$", "{CLAUDE_PLUGIN_ROOT}"].join("");

const READ_TOOLS = [
  "get_composition",
  "get_payment_evidence",
  "get_policy",
  "get_rental",
  "get_resource",
  "list_rentals",
  "list_resources",
];
const WRITE_TOOLS = ["activate_rental", "operate_device", "release_rental", "reserve_resource"];
/** Planted in the AI client's environment: the launcher must not pass it to PAYG. */
const CLIENT_SECRET = "client-api-key-should-never-reach-payg-0123456789";

interface ServerCfg {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  env_vars?: string[];
}

/** The payg-rental server entry exactly as the client reads it from the plugin. */
export function clientServerConfig(
  kind: ClientKind,
  pluginRoot = PLUGIN_ROOT,
): {
  command: string;
  args: string[];
  cwd: string | undefined;
  passEnv: string[] | "all";
} {
  const file = kind === "claude-code" ? ".mcp.json" : ".codex-mcp.json";
  const s = JSON.parse(readFileSync(join(pluginRoot, file), "utf8")).mcpServers["payg-rental"] as ServerCfg;
  assert.ok(s, `${file} declares payg-rental`);
  if (kind === "claude-code") {
    // Claude Code expands ${CLAUDE_PLUGIN_ROOT} and passes its own environment through.
    return {
      command: s.command,
      args: s.args.map((a) => a.replaceAll(PLUGIN_ROOT_VAR, pluginRoot)),
      cwd: undefined,
      passEnv: "all",
    };
  }
  // Codex resolves cwd against the plugin root and passes only the named variables (plus its defaults).
  return { command: s.command, args: s.args, cwd: resolve(pluginRoot, s.cwd ?? "."), passEnv: s.env_vars ?? [] };
}

export interface Session extends Customer {
  kind: ClientKind;
  tools: string[];
  mcpPid: () => number | null;
}

/** Start the MCP server the way `kind` would, for profile `profile` (undefined = client default). */
export async function launch(kind: ClientKind, home: string, profile?: string, pluginRoot = PLUGIN_ROOT): Promise<Session> {
  const c = clientServerConfig(kind, pluginRoot);
  const cwd = tmpdir();
  const clientEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    CLIENT_API_KEY: CLIENT_SECRET,
    ...(profile ? { PAYG_PROFILE: profile } : {}),
  };
  const env =
    c.passEnv === "all"
      ? clientEnv
      : Object.fromEntries(Object.entries(clientEnv).filter(([k]) => ["PATH", "HOME", ...c.passEnv].includes(k)));
  const transport = new StdioClientTransport({ command: c.command, args: c.args, cwd: c.cwd ?? cwd, env, stderr: "pipe" });
  let err = "";
  transport.stderr?.on("data", (d) => {
    err += d.toString();
  });
  const client = new Client({ name: `p1c-${kind}`, version: "0.0.0" });
  await client.connect(transport);
  const pid = transport.pid as number;
  const exited = new Promise<void>((r) => {
    client.onclose = () => r();
  });
  const tools = (await client.listTools()).tools.map((t) => t.name).sort();
  let homeDir = "";
  let providerUrl = "";
  try {
    const p = JSON.parse(readFileSync(join(home, ".payg/profiles", `${profile ?? "demo"}.json`), "utf8"));
    homeDir = p.home;
    providerUrl = p.providerUrl;
  } catch {
    /* no profile: stand-in server */
  }
  const mcpPid = () => {
    try {
      const out = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).trim();
      return out ? Number(out.split("\n")[0]) : null;
    } catch {
      return null;
    }
  };
  return {
    kind,
    name: `${kind}:${profile ?? "default"}`,
    home: homeDir,
    providerUrl,
    client,
    pid,
    exited,
    stderr: () => err,
    close: () => client.close(),
    tools,
    mcpPid,
  };
}

const normalize = (x: unknown): unknown =>
  JSON.parse(JSON.stringify(x, (k, v) => (k === "observedAt" || k === "generatedAt" ? undefined : v)));
const walk = (n: any, out: any[] = []) => {
  out.push(n);
  for (const c of n.children ?? []) walk(c, out);
  return out;
};

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
}

export async function runIntegrationCheck() {
  const tr = new Transcript();
  const S = "p1c";
  const gates: Record<string, "PASS"> = {};
  const examples: Record<string, unknown> = {};
  const oldHome = process.env.HOME;
  const home = mkdtempSync(join(tmpdir(), "payg-p1c-home-"));
  chmodSync(home, 0o700);
  process.env.HOME = home;
  const sessions: Session[] = [];
  let payg: Payg | undefined;
  const leaks: string[] = [];
  const outputs: string[] = [];
  const callT = async (m: Session, tool: string, args: Record<string, unknown> = {}) => {
    const e = await call(tr, `${S}:${m.kind}`, m, tool, args);
    outputs.push(JSON.stringify(e));
    return e;
  };
  const open = async (kind: ClientKind, profile?: string) => {
    const s = await launch(kind, home, profile);
    sessions.push(s);
    return s;
  };

  try {
    // ------------------------------------------------------------------ C1 packaging
    const claudeManifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, ".claude-plugin/plugin.json"), "utf8"));
    const codexManifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, ".codex-plugin/plugin.json"), "utf8"));
    assert.equal(claudeManifest.name, "payg-rentals");
    assert.equal(codexManifest.name, "payg-rentals");
    assert.equal(claudeManifest.version, codexManifest.version, "one plugin, one version for both clients");
    assert.equal(codexManifest.skills, "./skills/");
    assert.equal(codexManifest.mcpServers, "./.codex-mcp.json");
    const claudeMarket = JSON.parse(readFileSync(join(ROOT, ".claude-plugin/marketplace.json"), "utf8"));
    const codexMarket = JSON.parse(readFileSync(join(ROOT, ".agents/plugins/marketplace.json"), "utf8"));
    assert.equal(resolve(ROOT, claudeMarket.plugins[0].source), PLUGIN_ROOT);
    assert.equal(resolve(ROOT, codexMarket.plugins[0].source.path), PLUGIN_ROOT);
    const cc = clientServerConfig("claude-code");
    const cx = clientServerConfig("codex");
    assert.deepEqual(cc.args.slice(-2), [join(PLUGIN_ROOT, "bin/payg.mjs"), "mcp"]);
    assert.equal(resolve(cx.cwd as string, cx.args[0]), join(PLUGIN_ROOT, "bin/payg.mjs"), "both clients run the same launcher");
    const skill = readFileSync(join(PLUGIN_ROOT, "skills/payg-rentals/SKILL.md"), "utf8");
    assert.match(skill, /^---\nname: payg-rentals\ndescription: .+\n---\n/);
    for (const term of [
      "MOCK",
      "LIVE",
      "STALE",
      "UNKNOWN",
      "PARTIAL",
      "mock_pending",
      "REFUND_DUE",
      "REFUND_PENDING",
      "REFUNDED",
      "PAYMENT_PENDING",
    ])
      assert.ok(skill.includes(term), `skill explains ${term}`);
    // Every error code the MCP server can return is explained in the skill.
    const codes = new Set<string>();
    for (const f of filesUnder(join(ROOT, "apps/rental-mcp/src")).filter(
      (f) => f.endsWith(".ts") && !f.includes("/dashboard/") && !f.includes("/payments/"),
    ))
      for (const m of readFileSync(f, "utf8").matchAll(/new ToolError\(\s*"([A-Z_]+)"/g)) codes.add(m[1]);
    const missing = [...codes].filter((c) => !skill.includes(`\`${c}\``));
    assert.deepEqual(missing, [], "every ToolError code is in the skill's error table");
    // Nothing in the plugin or the marketplaces carries a secret, a key, a non-loopback URL or a live setting.
    const shipped = [
      ...filesUnder(PLUGIN_ROOT),
      join(ROOT, ".claude-plugin/marketplace.json"),
      join(ROOT, ".agents/plugins/marketplace.json"),
    ];
    for (const f of shipped) {
      const text = readFileSync(f, "utf8");
      assert.deepEqual(scanArtifact(text), [], `${relative(ROOT, f)}: secret scan`);
      assert.doesNotMatch(
        text,
        /testnet\.env|mnemonic|private[_ ]?key|PAYG_PAYMENT_MODE=live|algonode|explorer\./i,
        `${relative(ROOT, f)}`,
      );
      for (const u of text.match(/https?:\/\/[^\s"')`]+/g) ?? [])
        assert.ok(
          /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u) || u.startsWith("https://anthropic.com/claude-code/marketplace.schema.json"),
          `${relative(ROOT, f)}: non-loopback URL ${u}`,
        );
    }
    tr.add(S, "c1.packaging", {
      claudeManifest: claudeManifest.name,
      codexManifest: codexManifest.name,
      errorCodes: [...codes].sort(),
      shipped: shipped.map((f) => relative(ROOT, f)),
    });
    gates["C1 packaging (one plugin, two manifests, shared skill and launcher, no secrets)"] = "PASS";

    // ------------------------------------------------------------------ C4a nothing running yet
    for (const kind of ["claude-code", "codex"] as ClientKind[]) {
      const s = await open(kind);
      assert.deepEqual(s.tools, ["get_setup_status"], `${kind}: stand-in server only`);
      const r = (await s.client.callTool({ name: "get_setup_status", arguments: {} })) as any;
      assert.equal(r.structuredContent.code, "PAYG_NOT_RUNNING");
      assert.equal(r.structuredContent.mode, "MOCK");
      assert.match(r.structuredContent.message, /npm run payg:up/);
      const other = (await s.client.callTool({ name: "list_rentals", arguments: {} })) as any;
      assert.equal(other.isError, true);
      await s.close();
    }
    gates["C4 not running → stand-in explains how to start PAYG (both clients)"] = "PASS";

    // ------------------------------------------------------------------ start PAYG (payg:up)
    payg = await startPayg({ dashboardPort: 0 });
    const { t } = payg;
    const dash = payg.dashboard.url.replace(/\/$/, "");
    const api = async (path: string) => {
      const r = await fetch(`${dash}${path}`);
      const text = await r.text();
      outputs.push(text);
      return JSON.parse(text);
    };
    for (const f of Object.values(payg.profileFiles)) assert.equal(statSync(f).mode & 0o777, 0o600, "profile is 0600");
    assert.equal(statSync(profileDir()).mode & 0o777, 0o700, "profile dir is 0700");
    const PROFILE_KEYS = [
      "capability",
      "createdAt",
      "dashboardUrl",
      "description",
      "deviceUrl",
      "home",
      "mode",
      "name",
      "netGuard",
      "pid",
      "providerUrl",
      "repoRoot",
      "version",
    ];
    for (const p of Object.values(payg.profiles)) {
      assert.deepEqual(Object.keys(p).sort(), PROFILE_KEYS, "profile has only the known keys");
      // Paths look like base64 to the scanner; everything else is scanned as is.
      const scrubbed = { ...p, repoRoot: "<path>", home: "<path>", netGuard: { nodeOptions: "<path>", log: "<path>" } };
      assert.deepEqual(scanArtifact(JSON.stringify(scrubbed)), [], "profile holds no secret");
      for (const s of customerSecrets(p.home)) assert.ok(!JSON.stringify(p).includes(s), "profile holds no renter secret");
    }
    assert.notEqual(payg.profiles.demo.home, payg.profiles.readonly.home, "each profile has its own home");

    // ------------------------------------------------------------------ C2 launch as each client
    const claude = await open("claude-code");
    const codex = await open("codex");
    const claudeRo = await open("claude-code", "readonly");
    const codexRo = await open("codex", "readonly");
    for (const s of [claude, codex]) assert.deepEqual(s.tools, [...READ_TOOLS, ...WRITE_TOOLS].sort(), `${s.kind}: demo tools`);
    for (const s of [claudeRo, codexRo]) assert.deepEqual(s.tools, READ_TOOLS, `${s.kind}: readonly tools`);
    const listed = (await claude.client.listTools()).tools;
    for (const tool of listed) {
      const ro = tool.annotations?.readOnlyHint === true;
      assert.equal(ro, READ_TOOLS.includes(tool.name), `${tool.name} readOnlyHint`);
    }
    // The client's own environment (API keys) does not reach PAYG.
    for (const s of [claude, codex]) {
      const pid = await until(`${s.kind} MCP child`, () => s.mcpPid());
      const env = osEnvironment(pid).raw;
      assert.ok(env.includes("PAYG_MCP_HOME="), "inspected the MCP process environment");
      assert.ok(!env.includes(CLIENT_SECRET), `${s.kind}: client secret not passed to PAYG`);
    }
    // Launcher refusals: nothing of PAYG starts.
    const refuse = async (name: string, mutate: (p: any) => void, mode = 0o600) => {
      const p = JSON.parse(readFileSync(payg!.profileFiles.demo, "utf8"));
      p.name = name;
      mutate(p);
      const f = join(profileDir(), `${name}.json`);
      writeFileSync(f, JSON.stringify(p), { mode });
      chmodSync(f, mode);
      const s = await open("claude-code", name);
      const r = (await s.client.callTool({ name: "get_setup_status", arguments: {} })) as any;
      await s.close();
      rmSync(f);
      assert.deepEqual(s.tools, ["get_setup_status"], `${name}: refused`);
      return r.structuredContent.code as string;
    };
    const refusals = {
      liveMode: await refuse("live-mode", (p) => {
        p.mode = "live";
      }),
      remoteProvider: await refuse("remote-provider", (p) => {
        p.providerUrl = "https://provider.example.com";
      }),
      worldReadable: await refuse("world-readable", () => {}, 0o644),
      stalePid: await refuse("stale-pid", (p) => {
        p.pid = 2 ** 22 + 12345;
      }),
      badGuard: await refuse("bad-guard", (p) => {
        p.netGuard.nodeOptions = "--require /tmp/evil.js";
      }),
    };
    assert.deepEqual(refusals, {
      liveMode: "PROFILE_REFUSED",
      remoteProvider: "PROFILE_REFUSED",
      worldReadable: "PROFILE_REFUSED",
      stalePid: "PAYG_NOT_RUNNING",
      badGuard: "PROFILE_REFUSED",
    });
    tr.add(S, "c2.launch", { claude: claude.tools, codex: codex.tools, readonly: claudeRo.tools, refusals });
    gates["C2 launched exactly as Claude Code and Codex do (tools, annotations, env isolation, refusals)"] = "PASS";

    // ------------------------------------------------------------------ C3 workflows, both clients, one state
    const counters = () => sideEffectCounters(t, [claude, codex, claudeRo, codexRo]);
    const cfg = t.topo.customer;
    const resources = await callT(claude, "list_resources");
    assert.equal(resources.ok, true);
    assert.ok(JSON.stringify(resources.data).includes(cfg.resourceId));
    // payg:up runs the agent-paced holds (people and agents confirm before paying).
    assert.match(
      JSON.stringify(resources.data),
      new RegExp(`"holdSec":${AGENT_HOLDS.compositeSec["media-campaign"]}\\b`),
      "agent-paced hold",
    );
    const pol = await callT(claude, "get_policy");
    assert.equal(pol.ok, true);
    const r = await callT(claude, "reserve_resource", {
      requestId: "p1c-claude-0001",
      resourceId: cfg.resourceId,
      durationSec: cfg.durationSec,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    const rentalId = r.data.rentalId as string;
    let a = await callT(claude, "activate_rental", { rentalId });
    if (!a.ok && a.code === "PAYMENT_PENDING")
      a = await until("activation", async () => {
        const x = await callT(claude, "activate_rental", { rentalId });
        return x.ok ? x : null;
      });
    assert.equal(a.ok, true, JSON.stringify(a));
    await until("every level ACTIVE", async () => {
      const c = await callT(claude, "get_composition", { rentalId });
      return c.ok && walk(c.data.root).length === 6 && walk(c.data.root).every((n) => n.rentalStatus === "ACTIVE") ? c : null;
    });
    // Same state through Claude Code, Codex and the dashboard.
    const views = async () => ({
      claude: {
        list: await callT(claude, "list_rentals"),
        comp: await callT(claude, "get_composition", { rentalId }),
        pay: await callT(claude, "get_payment_evidence", { rentalId }),
        policy: await callT(claude, "get_policy"),
      },
      codex: {
        list: await callT(codex, "list_rentals"),
        comp: await callT(codex, "get_composition", { rentalId }),
        pay: await callT(codex, "get_payment_evidence", { rentalId }),
        policy: await callT(codex, "get_policy"),
      },
      dashboard: {
        list: await api("/api/rentals"),
        comp: await api(`/api/rentals/${rentalId}/composition`),
        pay: await api(`/api/rentals/${rentalId}/payments`),
        policy: await api("/api/policy"),
      },
    });
    const same = (v: Awaited<ReturnType<typeof views>>, what: string) => {
      for (const k of ["list", "comp", "pay", "policy"] as const) {
        assert.deepEqual(normalize(v.codex[k]), normalize(v.claude[k]), `${what}: codex ${k} == claude ${k}`);
        assert.deepEqual(normalize(v.dashboard[k]), normalize(v.claude[k]), `${what}: dashboard ${k} == claude ${k}`);
        assert.equal(v.claude[k].mode, "MOCK");
      }
    };
    const before = await counters();
    const active = await views();
    same(active, "active");
    assert.deepEqual(await counters(), before, "reads through both clients and the dashboard change nothing");
    // Provider counts are computed by PAYG (summary.providers), identical in both clients and the dashboard.
    for (const v of [active.claude.comp, active.codex.comp, active.dashboard.comp])
      assert.deepEqual(v.data.summary.providers, { total: 6, composite: 2, primitive: 4, unidentified: 0 });
    const ev = active.claude.pay.data;
    assert.ok(JSON.stringify(ev).includes('"mock"'), "MOCK evidence label");
    examples.active = { composition: active.claude.comp, payments: active.claude.pay };

    // Codex operates and releases the rental Claude Code started (same profile = same renter).
    const op = await callT(codex, "operate_device", { rentalId, operation: cfg.operations[0] });
    assert.equal(op.ok, true, JSON.stringify(op));
    const rel = await callT(codex, "release_rental", { rentalId });
    assert.equal(rel.ok, true, JSON.stringify(rel));
    await until(
      "every level ENDED and released",
      async () => {
        const c = await callT(claude, "get_composition", { rentalId });
        const ns = c.ok ? walk(c.data.root) : [];
        return ns.length === 6 &&
          ns.every((n) => n.rentalStatus === "ENDED" && n.releaseObligations.every((o: any) => o.state === "done" || o.state === "none"))
          ? c
          : null;
      },
      30_000,
    );
    const ended = await views();
    same(ended, "after release");
    examples.ended = ended.claude.comp;
    tr.add(S, "c3.one_state", {
      rentalId,
      levels: walk(ended.claude.comp.data.root).map((n) => `${n.path || "(root)"}:${n.rentalStatus}`),
    });
    gates["C3 full lifecycle via Claude Code and Codex configs; both clients and the dashboard show one state"] = "PASS";

    // ------------------------------------------------------------------ C4 failure display and MOCK disclosure
    const victim = t.topo.drills.componentUnavailable.providerId;
    await t.killPrimitive(victim);
    const down = {
      claude: await callT(claude, "get_composition", { rentalId }),
      codex: await callT(codex, "get_composition", { rentalId }),
      dashboard: await api(`/api/rentals/${rentalId}/composition`),
    };
    for (const v of Object.values(down)) {
      assert.equal(v.data.root.completeness, "PARTIAL");
      const n = walk(v.data.root).find((x) => x.providerId?.includes?.("livestream") || x.role === "livestream");
      assert.ok(n, "livestream node present");
      assert.notEqual(n.freshness, "LIVE");
      assert.notEqual(n.rentalStatus, "ACTIVE");
    }
    assert.deepEqual(normalize(down.codex), normalize(down.claude));
    assert.deepEqual(normalize(down.dashboard), normalize(down.claude));
    await t.restorePrimitive(victim);
    for (const o of outputs) {
      assert.doesNotMatch(
        o,
        /"explorerUrl":"|"confirmedRound":\d|lora\.algokit|allo\.info|https?:\/\/(?!127\.0\.0\.1|localhost)/i,
        "no explorer link, round or external URL in MOCK",
      );
    }
    gates["C4 provider down → UNKNOWN/PARTIAL in both clients and the dashboard; MOCK everywhere"] = "PASS";

    // ------------------------------------------------------------------ C5 payment boundary and isolation
    // (a) Policy denies → refused by PAYG, zero signatures, nothing settled.
    const deniedHome = mkdtempSync(join(t.dir, "customers", "denied-"));
    chmodSync(deniedHome, 0o700);
    const pol0 = JSON.parse(readFileSync(join(payg.profiles.demo.home, "policy.json"), "utf8"));
    writeFileSync(join(deniedHome, "policy.json"), JSON.stringify({ ...pol0, maxPerTx: "1" }), { mode: 0o600 });
    const deniedProfile = { ...payg.profiles.demo, name: "denied", home: deniedHome, dashboardUrl: null };
    const deniedFile = join(profileDir(), "denied.json");
    writeFileSync(deniedFile, JSON.stringify(deniedProfile), { mode: 0o600 });
    const denied = await open("codex", "denied");
    const cBefore = await counters();
    const dr = await callT(denied, "reserve_resource", {
      requestId: "p1c-denied-0001",
      resourceId: cfg.resourceId,
      durationSec: cfg.durationSec,
    });
    assert.equal(dr.ok, true, JSON.stringify(dr));
    const da = await callT(denied, "activate_rental", { rentalId: dr.data.rentalId });
    assert.equal(da.ok, false);
    assert.equal(da.code, "PAYMENT_REJECTED");
    assert.ok((da.details?.policyViolations ?? []).length >= 1, JSON.stringify(da));
    assert.equal(signedCount(denied), 0, "zero signatures");
    assert.ok(
      journal(denied).every((p) => p.txId === null),
      "no transaction id in the journal",
    );
    const cAfter = await counters();
    assert.equal(cAfter.facilitatorSettlements, cBefore.facilitatorSettlements, "nothing settled");
    assert.equal(cAfter.providerPayments, cBefore.providerPayments, "no provider payment");
    assert.equal(cAfter.customerSignatures, cBefore.customerSignatures, "no signature anywhere");
    examples.policy_denied = da;
    rmSync(deniedFile);

    // (b) Read-only profile cannot change anything.
    const roBefore = await counters();
    for (const tool of WRITE_TOOLS) {
      const x = (await claudeRo.client.callTool({
        name: tool,
        arguments: { rentalId, requestId: "p1c-ro-0001", resourceId: cfg.resourceId, durationSec: 60, operation: "x/y" },
      })) as any;
      assert.equal(x.isError, true, `readonly ${tool} refused`);
    }
    assert.deepEqual(await counters(), roBefore, "read-only attempts change nothing");

    // (c) Profiles do not share rentals or payments.
    const roList = await callT(claudeRo, "list_rentals");
    assert.equal(roList.ok, true);
    assert.equal(roList.data.items.length, 0, "readonly profile sees none of demo's rentals");
    const roComp = await callT(codexRo, "get_composition", { rentalId });
    const roPay = await callT(codexRo, "get_payment_evidence", { rentalId });
    assert.equal(roComp.ok, false, "demo rental not readable from readonly");
    assert.equal(roPay.ok, false, "demo payments not readable from readonly");
    const deniedList = await callT(denied, "list_rentals");
    assert.ok(!JSON.stringify(deniedList).includes(rentalId), "denied profile does not see demo's rental");
    assert.notEqual(
      JSON.parse(readFileSync(join(payg.profiles.readonly.home, "secrets.json"), "utf8")).agentRef,
      JSON.parse(readFileSync(join(payg.profiles.demo.home, "secrets.json"), "utf8")).agentRef,
      "distinct renter identities",
    );
    await denied.close();

    // (d) Secrets: every tool output, dashboard body and MCP log.
    const secrets = [
      ...customerSecrets(payg.profiles.demo.home),
      ...customerSecrets(payg.profiles.readonly.home),
      ...customerSecrets(deniedHome),
    ];
    const logs = sessions.map((s) => s.stderr()).join("\n");
    for (const text of [...outputs, logs]) {
      assertNoSecrets(text, secrets);
      leaks.push(...scanArtifact(text));
    }
    assert.deepEqual(leaks, [], "secret scan");
    gates["C5 policy denial → zero signatures; readonly cannot change state; profiles isolated; no secrets"] = "PASS";

    // ------------------------------------------------------------------ C4b stop PAYG → profiles removed
    for (const s of sessions) await s.close().catch(() => {});
    await payg.stop();
    payg = undefined;
    assert.deepEqual(readdirSync(profileDir()), [], "payg:up removed its profiles");
    const after = await open("codex");
    assert.deepEqual(after.tools, ["get_setup_status"]);
    await after.close();
    gates["C4 PAYG stopped → profiles removed → stand-in again"] = "PASS";

    return { gates, transcript: tr, examples };
  } finally {
    for (const s of sessions) await s.close().catch(() => {});
    if (payg) await payg.stop().catch(() => {});
    process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
}

export type IntegrationResult = Awaited<ReturnType<typeof runIntegrationCheck>>;
export type { Envelope };
