// Task 010.1: multi-process fixtures for the mock runtime tests. Every child runs on 127.0.0.1;
// readiness is awaited on each child's ready line (no sleeps, no polling).
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { newKey } from "../../rental-server/test/helpers.ts";
import { MAIN, type McpProc, privateTempDir, ROOT } from "./helpers.ts";

export const NODE_ARGS = ["--no-warnings=ExperimentalWarning", "--import", "tsx"];
export const SERVER_MAIN = join(ROOT, "apps/rental-server/src/main.ts");
export const DEVICE_MAIN = join(ROOT, "apps/device-sim/src/main.ts");
export const FACILITATOR_MAIN = join(ROOT, "apps/rental-mcp/src/runtime/mock-facilitator-main.ts");
export const JOURNAL_CLI = join(ROOT, "apps/rental-mcp/src/cli/journal-inspect.ts");
export const SECRET = "d1-introspect-secret-0123456789";
export const NETWORK = "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe";
export const USDC = "10458941";

export async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const { port } = s.address() as { port: number };
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** A child process whose stdout/stderr lines can be awaited. */
export function child(entry: string, env: Record<string, string>) {
  const c: ChildProcess = spawn(process.execPath, [...NODE_ARGS, entry], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines: string[] = [];
  const waiters: { re: RegExp; resolve: (l: string) => void }[] = [];
  const check = () => {
    for (const w of [...waiters]) {
      const hit = lines.find((l) => w.re.test(l));
      if (hit) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(hit);
      }
    }
  };
  for (const s of [c.stdout!, c.stderr!])
    createInterface({ input: s }).on("line", (l) => {
      lines.push(l);
      check();
    });
  const exited = new Promise<number | null>((r) => c.once("exit", (code) => r(code)));
  return {
    pid: c.pid,
    lines,
    waitFor: (re: RegExp) =>
      new Promise<string>((resolve, reject) => {
        waiters.push({ re, resolve });
        check();
        void exited.then(() => setImmediate(() => reject(new Error(`${entry} exited before ${re}:\n${lines.join("\n")}`))));
      }),
    stop: async () => {
      if (c.exitCode === null && c.signalCode === null) {
        c.kill("SIGTERM");
        await exited;
      }
    },
  };
}

/** mock facilitator + rental-server + device-sim, each its own process. */
export async function startStack(opts: { holdSettle?: boolean } = {}) {
  const dir = privateTempDir("payg-d1-");
  const stops: (() => Promise<void>)[] = [];
  const evidenceFile = join(dir, "facilitator-evidence.jsonl");
  const fac = child(FACILITATOR_MAIN, {
    MOCK_FACILITATOR_PORT: "0",
    MOCK_FACILITATOR_EVIDENCE: evidenceFile,
    ...(opts.holdSettle ? { MOCK_FACILITATOR_HOLD_SETTLE: "1" } : {}),
  });
  stops.push(fac.stop);
  const facUrl = JSON.parse(await fac.waitFor(/"event":"mock_facilitator\.start"/)).url as string;
  const payTo = newKey().address;
  const dbPath = join(dir, "provider.sqlite");
  const port = await freePort();
  const server = child(SERVER_MAIN, {
    PROVIDER_ADDRESS: payTo,
    INTROSPECT_SECRET: SECRET,
    DB_PATH: dbPath,
    PORT: String(port),
    FACILITATOR_URL: facUrl,
    ALGOD_URL: facUrl,
    INDEXER_URL: facUrl,
  });
  stops.push(server.stop);
  await server.waitFor(/"event":"server\.start"/);
  const providerUrl = `http://127.0.0.1:${port}`;
  const devPort = await freePort();
  const device = child(DEVICE_MAIN, { RENTAL_SERVER_URL: providerUrl, INTROSPECT_SECRET: SECRET, PORT: String(devPort) });
  stops.push(device.stop);
  await device.waitFor(/listening on/);
  const deviceUrl = `http://127.0.0.1:${devPort}`;

  /** A fresh MCP home (renter identity) with an owner-written spending policy. */
  const newHome = (name: string) => {
    const home = join(dir, name);
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(
      join(home, "policy.json"),
      JSON.stringify({
        version: 1,
        maxPerTx: "100000",
        maxPerSession: "200000",
        maxPerDay: "200000",
        allowedProviders: [providerUrl],
        allowedRecipients: [payTo],
        allowedAssets: [{ network: NETWORK, asaId: USDC }],
        allowedNetworks: [NETWORK],
      }),
      { mode: 0o600 },
    );
    return home;
  };
  const mcpEnv = (home: string) => ({
    PAYG_PAYMENT_MODE: "mock",
    PAYG_PROVIDER_URL: providerUrl,
    PAYG_DEVICE_URL: deviceUrl,
    PAYG_MCP_HOME: home,
    PAYG_MCP_CAPABILITY: "reserve",
  });
  const evidence = async () => (await (await fetch(`${facUrl}/_mock/evidence`)).json()) as any;
  const journal = (home: string) => {
    const j = spawnSync(process.execPath, [...NODE_ARGS, JOURNAL_CLI], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? "", PAYG_MCP_HOME: home, PAYG_PROVIDER_URL: providerUrl },
      encoding: "utf8",
    });
    assert.equal(j.status, 0, j.stderr);
    return { raw: j.stdout, data: JSON.parse(j.stdout) };
  };
  return {
    dir,
    fac,
    server,
    facUrl,
    providerUrl,
    deviceUrl,
    payTo,
    dbPath,
    evidenceFile,
    newHome,
    mcpEnv,
    evidence,
    journal,
    stop: async () => {
      for (const s of stops.reverse()) await s().catch(() => undefined);
    },
  };
}

/** Real MCP binary over stdio, with access to the child pid (for SIGKILL drills). */
export async function startMcpProc(env: Record<string, string>): Promise<McpProc & { pid: number; exited: Promise<void> }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...NODE_ARGS, MAIN],
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? "", ...env },
    stderr: "pipe",
  });
  let err = "";
  transport.stderr?.on("data", (c) => {
    err += c.toString();
  });
  const client = new Client({ name: "d1-drill", version: "0.0.0" });
  await client.connect(transport);
  const pid = transport.pid as number;
  const exited = new Promise<void>((r) => {
    client.onclose = () => r();
  });
  return { client, pid, exited, stderr: () => err, close: () => client.close() };
}

export const signedLines = (stderr: string) => stderr.split("\n").filter((l) => l.includes('"event":"mock_signer.signed"'));
export const payerOf = (stderr: string) =>
  JSON.parse(stderr.split("\n").find((l) => l.includes('"event":"mcp.started"')) ?? "{}").payer as string | undefined;
