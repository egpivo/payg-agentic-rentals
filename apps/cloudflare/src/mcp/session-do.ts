// McpSessionDO (Task 015 CF-4, design §3.1): the MCP session Durable Object, TRANSPORT ONLY. It plays
// the role the design gives to the `agents` SDK's McpAgent (see the PR for why the SDK itself is not
// used): Streamable HTTP for one `Mcp-Session-Id`, holding only what the session needs (its renter
// identity and the capability of its previous call). It never builds tools and never constructs a
// coordinator, signer, journal or key (D-2 condition 3): every JSON-RPC message is forwarded over RPC
// to the renter's RenterDO (`renter.handle(renter, message, capability)`), which runs it against its
// own McpServer.
//
// - The renter identity and the capability come from internal headers set by the payg-mcp Worker
//   from the validated OAuth grant; this DO is reachable only through that Worker (no route).
// - The session is bound to the renter identity that initialized it; a token of another renter is
//   refused (403 SESSION_RENTER_MISMATCH).
// - POST only, with JSON responses. A standalone GET event stream is not offered (405, allowed by the
//   Streamable HTTP transport). When the capability of a call differs from the previous call (a
//   refreshed token with fewer or more scopes), the response is an event stream that first carries
//   `notifications/tools/list_changed` (design §3.1 "Scopes per call").
// - DELETE ends the session. An idle session deletes itself after IDLE_TTL_MS (D-13(a)).
import { DurableObject, type DurableObjectState } from "cloudflare:workers";
import { alarmConfig } from "../alarms.ts";
import { DoSqlPort } from "../do-sql-port.ts";
import type { McpEnv } from "./env.ts";
import type { Capability } from "./renter-identity.ts";

export const H_RENTER = "x-payg-renter";
export const H_CAPABILITY = "x-payg-capability";
export const H_SESSION = "x-payg-session";

const SESSION_DDL =
  "CREATE TABLE IF NOT EXISTS mcp_session (id INTEGER PRIMARY KEY CHECK (id = 1), renter TEXT NOT NULL, capability TEXT NOT NULL, created_at INTEGER NOT NULL)";

type Json = Record<string, unknown>;

const rpcError = (status: number, code: number, message: string, id: unknown = null) =>
  Response.json({ jsonrpc: "2.0", error: { code, message }, id }, { status });

export class McpSessionDO extends DurableObject<McpEnv> {
  private readonly db: DoSqlPort;

  constructor(ctx: DurableObjectState, env: McpEnv) {
    super(ctx, env);
    this.db = new DoSqlPort(ctx.storage);
    void ctx.blockConcurrencyWhile(async () => this.db.exec(SESSION_DDL));
  }

  private row(): { renter: string; capability: string } | null {
    this.db.exec(SESSION_DDL); // idempotent: the table is gone after an idle deletion
    const r = this.db.prepare("SELECT renter, capability FROM mcp_session WHERE id = 1").get();
    return r ? { renter: String(r.renter), capability: String(r.capability) } : null;
  }

  async fetch(req: Request): Promise<Response> {
    const renter = req.headers.get(H_RENTER) ?? "";
    const capability = req.headers.get(H_CAPABILITY) as Capability | null;
    const sessionId = req.headers.get(H_SESSION) ?? "";
    if (!renter || (capability !== "readonly" && capability !== "reserve") || !sessionId)
      return rpcError(400, -32600, "bad session request");
    const row = this.row();
    if (req.method === "DELETE") {
      if (!row) return rpcError(404, -32001, "session not found");
      if (row.renter !== renter) return rpcError(403, -32003, "SESSION_RENTER_MISMATCH");
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.db.exec(SESSION_DDL);
      return new Response(null, { status: 200 });
    }
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });
    let body: unknown;
    try {
      body = JSON.parse(await req.text());
    } catch {
      return rpcError(400, -32700, "parse error");
    }
    const batch = Array.isArray(body);
    const messages = (batch ? body : [body]) as Json[];
    if (messages.length === 0 || messages.some((m) => !m || typeof m !== "object" || m.jsonrpc !== "2.0"))
      return rpcError(400, -32600, "invalid JSON-RPC message");
    const initializing = messages.some((m) => m.method === "initialize");
    if (initializing && batch) return rpcError(400, -32600, "initialize must not be batched");
    let listChanged = false;
    if (!row) {
      if (!initializing) return rpcError(404, -32001, "session not found");
      this.db
        .prepare("INSERT INTO mcp_session (id, renter, capability, created_at) VALUES (1, ?, ?, ?)")
        .run(renter, capability, Date.now());
    } else {
      if (row.renter !== renter) return rpcError(403, -32003, "SESSION_RENTER_MISMATCH");
      if (initializing) return rpcError(400, -32600, "session already initialized");
      if (row.capability !== capability) {
        listChanged = true;
        this.db.prepare("UPDATE mcp_session SET capability = ? WHERE id = 1").run(capability);
      }
    }
    const stub = this.env.RENTER_DO.get(this.env.RENTER_DO.idFromName(renter));
    const responses: Json[] = [];
    for (const m of messages) {
      const r = await stub.handle(renter, m, capability);
      if (!r.ok) return Response.json({ error: r.code, message: r.message }, { status: r.status });
      if (r.response) responses.push(r.response);
    }
    await this.ctx.storage.setAlarm(Date.now() + alarmConfig(this.env).idleTtlMs);
    const headers = new Headers({ "Mcp-Session-Id": sessionId });
    if (responses.length === 0) return new Response(null, { status: 202, headers });
    if (listChanged && (req.headers.get("accept") ?? "").includes("text/event-stream")) {
      const note = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };
      const events = [note, ...responses].map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`).join("");
      headers.set("Content-Type", "text/event-stream");
      headers.set("Cache-Control", "no-cache");
      return new Response(events, { status: 200, headers });
    }
    headers.set("Content-Type", "application/json");
    return new Response(JSON.stringify(batch ? responses : responses[0]), { status: 200, headers });
  }

  /** Idle session (D-13(a)): delete itself. */
  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
