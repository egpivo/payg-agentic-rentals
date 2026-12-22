#!/usr/bin/env node
// PAYG launcher (Task 011 Phase 1C), shared by the Claude Code and Codex plugin configs.
//
//   node payg.mjs [mcp]      start the payg-rental MCP server (stdio) for the selected profile
//   node payg.mjs dashboard  start the read-only dashboard for the selected profile
//
// The profile is the single configuration source: ~/.payg/profiles/<name>.json, written by
// `npm run payg:up`. Name: PAYG_PROFILE, default "demo". The launcher holds no logic beyond
// choosing and checking the configuration; every tool, every state and every payment decision
// stays in the existing MCP server, its payment policy and GuardedSigner.
//
// Checks before anything is started (any failure → nothing of PAYG is started):
//   - profile file and directory belong to this user and are not readable by others (0600 / 0700);
//   - mode is exactly "mock" (no live mode here, Gate E1 is not authorized);
//   - every URL is loopback; repoRoot holds the MCP entry point; the payg:up process is alive.
// When there is no usable profile, a minimal stand-in MCP server answers with one read-only tool,
// get_setup_status, that tells the agent (and the user) what to do. It never touches a rental.
//
// The child gets a minimal environment (PATH, HOME and the PAYG_* values from the profile): API
// keys or other secrets in the AI client's environment are not passed to PAYG.
// This file has no dependencies, because the plugin is copied into each client's plugin cache.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const START_HINT = "Start PAYG in the payg-agentic-rentals repository with `npm run payg:up`, then restart this agent session.";

const profileDir = () => join(homedir(), ".payg", "profiles");

class ProfileError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const isLoopbackUrl = (u) => {
  try {
    const url = new URL(u);
    return (url.protocol === "http:" || url.protocol === "https:") && LOOPBACK.has(url.hostname);
  } catch {
    return false;
  }
};

const privateToUser = (path, what) => {
  const st = statSync(path);
  if (typeof process.getuid === "function" && st.uid !== process.getuid())
    throw new ProfileError("PROFILE_REFUSED", `${what} is not owned by the current user`);
  if ((st.mode & 0o077) !== 0) throw new ProfileError("PROFILE_REFUSED", `${what} is readable or writable by other users`);
};

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** Load and check a profile. Throws ProfileError (PAYG_NOT_RUNNING or PROFILE_REFUSED). */
function loadProfile(name = process.env.PAYG_PROFILE?.trim() || "demo") {
  if (!PROFILE_NAME.test(name)) throw new ProfileError("PROFILE_REFUSED", "PAYG_PROFILE must be a short lowercase name");
  const dir = profileDir();
  const file = join(dir, `${name}.json`);
  if (!existsSync(file)) throw new ProfileError("PAYG_NOT_RUNNING", `PAYG is not running (no "${name}" profile). ${START_HINT}`);
  privateToUser(dir, "the profile directory");
  privateToUser(file, "the profile file");
  let p;
  try {
    p = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new ProfileError("PROFILE_REFUSED", "the profile file is not valid JSON");
  }
  if (p?.version !== 1 || p.name !== name) throw new ProfileError("PROFILE_REFUSED", "unexpected profile format");
  if (p.mode !== "mock") throw new ProfileError("PROFILE_REFUSED", "only MOCK profiles are supported (live payments are not authorized)");
  if (p.capability !== "readonly" && p.capability !== "reserve") throw new ProfileError("PROFILE_REFUSED", "unknown capability");
  for (const k of ["providerUrl", "deviceUrl"])
    if (!isLoopbackUrl(p[k])) throw new ProfileError("PROFILE_REFUSED", `${k} must be a loopback URL`);
  if (p.dashboardUrl !== null && !isLoopbackUrl(p.dashboardUrl))
    throw new ProfileError("PROFILE_REFUSED", "dashboardUrl must be a loopback URL");
  if (typeof p.repoRoot !== "string" || !isAbsolute(p.repoRoot) || !existsSync(join(p.repoRoot, "apps/rental-mcp/src/main.ts")))
    throw new ProfileError("PROFILE_REFUSED", "repoRoot does not hold the PAYG MCP server");
  if (typeof p.home !== "string" || !isAbsolute(p.home) || !existsSync(p.home))
    throw new ProfileError("PAYG_NOT_RUNNING", `the profile's MCP home is gone. ${START_HINT}`);
  if (!pidAlive(p.pid)) throw new ProfileError("PAYG_NOT_RUNNING", `PAYG is not running (payg:up has stopped). ${START_HINT}`);
  if (p.netGuard !== undefined) {
    const prefix = `--import ${pathToFileURL(p.repoRoot).href}/`;
    const ok =
      p.netGuard &&
      typeof p.netGuard.nodeOptions === "string" &&
      p.netGuard.nodeOptions.startsWith(prefix) &&
      !/\s/.test(p.netGuard.nodeOptions.slice(prefix.length)) &&
      typeof p.netGuard.log === "string" &&
      isAbsolute(p.netGuard.log);
    if (!ok) throw new ProfileError("PROFILE_REFUSED", "invalid network-guard settings");
  }
  return p;
}

const childEnv = (p, role) => ({
  PATH: process.env.PATH ?? "",
  HOME: homedir(),
  PAYG_PAYMENT_MODE: "mock",
  PAYG_PROVIDER_URL: p.providerUrl,
  PAYG_DEVICE_URL: p.deviceUrl,
  PAYG_MCP_HOME: p.home,
  PAYG_MCP_CAPABILITY: p.capability,
  ...(p.netGuard
    ? { NODE_OPTIONS: p.netGuard.nodeOptions, PAYG_NET_GUARD_LOG: p.netGuard.log, PAYG_NET_GUARD_ROLE: `${role}:${p.name}` }
    : {}),
});

function run(p, entry, role, extraEnv = {}) {
  const child = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", "--import", "tsx", join(p.repoRoot, entry)], {
    cwd: p.repoRoot,
    env: { ...childEnv(p, role), ...extraEnv },
    stdio: "inherit",
  });
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => child.kill(s));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

/** Stand-in MCP server (newline-delimited JSON-RPC on stdio) when no usable profile exists. */
function standIn(err) {
  const status = { ok: false, mode: "MOCK", code: err.code, message: err.message };
  const tool = {
    name: "get_setup_status",
    title: "PAYG setup status",
    description:
      "PAYG Agentic Rentals is not available in this session. Call this to get the reason and what the user should do. Effects: none.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };
  const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
  process.stderr.write(`${JSON.stringify({ event: "payg.launcher.unavailable", code: err.code, message: err.message })}\n`);
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        continue;
      }
      if (m.id === undefined) continue; // notifications
      const reply = (result) => send({ jsonrpc: "2.0", id: m.id, result });
      if (m.method === "initialize")
        reply({
          protocolVersion: m.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "payg-rental", version: "0.0.0-unavailable" },
          instructions: `PAYG is not available: ${err.message}`,
        });
      else if (m.method === "ping") reply({});
      else if (m.method === "tools/list") reply({ tools: [tool] });
      else if (m.method === "tools/call" && m.params?.name === "get_setup_status")
        reply({ content: [{ type: "text", text: `MOCK · PAYG unavailable (${err.code}): ${err.message}` }], structuredContent: status });
      else if (m.method === "tools/call")
        reply({ isError: true, content: [{ type: "text", text: `PAYG unavailable (${err.code}): ${err.message}` }] });
      else send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

const cmd = process.argv[2] ?? "mcp";
if (cmd !== "mcp" && cmd !== "dashboard") {
  process.stderr.write("usage: payg.mjs [mcp|dashboard]\n");
  process.exit(2);
}
let profile;
try {
  profile = loadProfile();
} catch (e) {
  if (!(e instanceof ProfileError)) throw e;
  if (cmd === "dashboard") {
    process.stderr.write(`PAYG dashboard not started (${e.code}): ${e.message}\n`);
    process.exit(2);
  }
  standIn(e);
}
if (profile) {
  if (cmd === "mcp") run(profile, "apps/rental-mcp/src/main.ts", "customer-mcp");
  else run(profile, "apps/rental-mcp/src/dashboard/main.ts", "dashboard", { PAYG_DASHBOARD_PORT: "0" });
}
