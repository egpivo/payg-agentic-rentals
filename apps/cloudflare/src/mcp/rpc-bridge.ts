// In-process MCP transport of the RenterDO (Task 015 CF-4, design §3.1): the McpAgent-style session
// DO forwards each JSON-RPC message over RPC (`renter.handle(...)`), and the RenterDO runs it against
// its `McpServer` instance through this transport. Two sessions (or two clients) of the same renter
// therefore share one McpServer, one coordinator and one journal, as one PAYG_MCP_HOME is shared
// today.
//
// Request ids of different sessions can collide (every client starts at 0), so each forwarded
// request gets a private id (`b<n>`) and its response is mapped back to the caller's id. Messages
// the server sends on its own (notifications, server-to-client requests) have no channel here and
// are dropped; the PAYG tools use none. No module-scope state or randomness (CF-0 F-1).
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

type Json = Record<string, unknown>;

export const isRequest = (m: Json) => typeof m.method === "string" && "id" in m && m.id !== null && m.id !== undefined;
export const isNotification = (m: Json) => typeof m.method === "string" && !("id" in m);

export class RpcBridgeTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private seq = 0;
  private readonly pending = new Map<string, (m: Json) => void>();

  async start(): Promise<void> {}

  async close(): Promise<void> {
    this.pending.clear();
    this.onclose?.();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const m = message as unknown as Json;
    if (("result" in m || "error" in m) && typeof m.id === "string") this.pending.get(m.id)?.(m);
  }

  /** Run one client request through the server; resolves with the response (caller's id restored). */
  request(message: Json): Promise<Json> {
    if (!this.onmessage) return Promise.reject(new Error("bridge not connected"));
    const internal = `b${++this.seq}`;
    const original = message.id;
    return new Promise((resolve) => {
      this.pending.set(internal, (resp) => {
        this.pending.delete(internal);
        resolve({ ...resp, id: original });
      });
      this.onmessage!({ ...message, id: internal } as unknown as JSONRPCMessage);
    });
  }

  /** Deliver a client notification (no response). */
  notify(message: Json): void {
    this.onmessage?.(message as unknown as JSONRPCMessage);
  }
}
