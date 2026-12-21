// Test fixtures: a real rental-server (mock facilitator/chain, real SQLite) on a loopback port,
// a "lost response" proxy, and an MCP stdio client that spawns the real entry point.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Resource } from "@payg/rental-domain";
import { type Harness, makeHarness, newKey } from "../../rental-server/test/helpers.ts";

/**
 * Temp dirs created by this test process are removed when it exits (Task 005.4.1, A4: leaked temp
 * dirs filled the disk and produced ENOSPC failures in unrelated tests). Child processes spawned
 * by a test only use dirs created by their parent, which outlives them.
 */
const createdTempDirs: string[] = [];
process.once("exit", () => {
  for (const d of createdTempDirs) rmSync(d, { recursive: true, force: true });
});
export const privateTempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  createdTempDirs.push(d);
  return d;
};

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const MAIN = join(ROOT, "apps/rental-mcp/src/main.ts");
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const PAYER = newKey().address;

/** A fresh, not-yet-created secrets home inside a private temp dir. */
export const tempHome = () => join(privateTempDir("payg-mcp-"), "home");

export interface Provider {
  h: Harness;
  url: string;
  close: () => Promise<void>;
  rentalCount: () => number;
}

export async function startProvider(opts: { catalog?: (payTo: string) => Resource[] } = {}): Promise<Provider> {
  const h = makeHarness(opts);
  const server = await new Promise<Server>((res) => {
    const s = serve({ fetch: h.app.fetch, port: 0, hostname: "127.0.0.1" }, () => res(s as unknown as Server)) as unknown as Server;
  });
  const port = (server.address() as AddressInfo).port;
  return {
    h,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => server.close(() => r())),
    rentalCount: () => (h.db.prepare("SELECT COUNT(*) AS n FROM rentals").get() as { n: number }).n,
  };
}

/** Small loopback HTTP server for client tests. */
export async function startHttp(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

const readBody = (req: IncomingMessage) =>
  new Promise<string>((r) => {
    let b = "";
    req.on("data", (c) => {
      b += c;
    });
    req.on("end", () => r(b));
  });

/**
 * Forwards requests to the provider. While `dropReserve` is true, POST /rentals is forwarded
 * (the provider commits it) and then the client connection is destroyed: a lost response.
 */
export async function startLossyProxy(target: string) {
  const state = { dropReserve: true, reserveSeen: [] as Record<string, string | undefined>[] };
  const srv = await startHttp(async (req, res) => {
    const body = await readBody(req);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string" && k !== "host" && k !== "connection") headers[k] = v;
    const upstream = await fetch(`${target}${req.url}`, { method: req.method, headers, body: body || undefined });
    const text = await upstream.text();
    if (req.method === "POST" && req.url === "/rentals") {
      state.reserveSeen.push({ renterKey: req.headers["x-renter-key"] as string, agentRef: req.headers["x-agent-ref"] as string, body });
      if (state.dropReserve) {
        req.socket.destroy();
        return;
      }
    }
    res.writeHead(upstream.status, { "content-type": "application/json" });
    res.end(text);
  });
  return { ...srv, state };
}

export interface McpProc {
  client: Client;
  stderr: () => string;
  close: () => Promise<void>;
}

/** Spawn the real stdio MCP server and connect an MCP client to it. */
export async function startMcp(env: Record<string, string>): Promise<McpProc> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--no-warnings=ExperimentalWarning", "--import", "tsx", MAIN],
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? "", ...env },
    stderr: "pipe",
  });
  let err = "";
  transport.stderr?.on("data", (c) => {
    err += c.toString();
  });
  const client = new Client({ name: "acceptance-test", version: "0.0.0" });
  await client.connect(transport);
  return { client, stderr: () => err, close: () => client.close() };
}

export type Envelope = { ok: boolean; mode?: string; data?: any; code?: string; message?: string; retryable?: boolean; details?: any };

/** Call a tool and return the parsed envelope plus the raw text (for leakage checks). */
export async function call(m: McpProc, name: string, args: Record<string, unknown> = {}) {
  const r = (await m.client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
  const text = r.content.map((c) => c.text).join("\n");
  let env: Envelope;
  try {
    env = JSON.parse(text);
  } catch {
    env = { ok: false, code: "NON_JSON", message: text };
  }
  return { env, text, isError: !!r.isError };
}

/** A non-exclusive catalogue: a duplicate reservation would NOT be refused by occupancy. */
export const sharedCatalog = (payTo: string): Resource[] => [
  {
    resourceId: "lic-seat-01",
    type: "license-seat",
    title: "Shared seat",
    exclusive: false,
    available: true,
    pricing: [{ durationSec: 300, amount: "10000" }],
    asset: { network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe", asaId: "10458941", decimals: 6 },
    payTo,
    holdSec: 90,
    refundPolicy: "none",
    operations: ["use"],
  },
];

/** A process id that is certainly not running (a child that has exited). */
export async function deadPid(): Promise<number> {
  const { spawn } = await import("node:child_process");
  const c = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  const pid = c.pid as number;
  await new Promise((r) => c.on("exit", r));
  return pid;
}
