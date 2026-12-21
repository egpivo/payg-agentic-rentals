// MCP tool surface (docs/architecture/agent-provider-interaction.md §2), Task 005.2 subset:
// list_resources, get_resource, get_rental (rental_readonly) + reserve_resource (opt-in).
// Envelope: {ok:true, mode, data} | {ok:false, mode, code, message, retryable, details?}; mode is the
// Task 011.0 marker ("MOCK" until Gate E1). Every response
// text passes through the redactor; renterKeys are never part of any output.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Capability, PaymentMode } from "./config.ts";
import type { RentalLifecycle } from "./lifecycle.ts";
import type { Logger, Redactor } from "./log.ts";
import { type RentalAgent, ToolError } from "./reservations.ts";

export const SERVER_NAME = "payg-rental";
export const SERVER_VERSION = "0.1.0";
/** operate_device operation: one segment (the original format), or "/"-separated segments for composite routing (Task 010.2). */
// A segment is never "." or ".." (no traversal-looking paths), never empty.
const OP_SEGMENT = String.raw`(?!\.{1,2}(?:/|$))[A-Za-z0-9_.-]+`;
export const OPERATION_RE = new RegExp(`^${OP_SEGMENT}(?:/${OP_SEGMENT})*$`);

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/);

/** Task 011.0: the mode marker on every tool result (MOCK until Gate E1). */
export const modeMarkerOf = (m: PaymentMode) => m.toUpperCase() as Uppercase<PaymentMode>;

export const serverInstructions = (mode: string) =>
  mode === "MOCK"
    ? "PAYG rental MCP in MOCK mode. Payments are SIMULATED: signing uses an ephemeral mock key, settlement goes to a " +
      "local mock facilitator, and no transaction is sent to any blockchain. Evidence in results (txId, payments) is a " +
      'mock settlement record, not on-chain proof; every result carries "mode":"MOCK". Payments are gated by the ' +
      "owner's local spending policy (policy.json in the MCP home); a denial names the policy reason (e.g. POLICY_MISSING), " +
      "and only the owner can change the policy."
    : `PAYG rental MCP in ${mode} mode. Every result carries "mode":"${mode}".`;

/**
 * Task 011.0 (PR #22 final review): errors the SDK produces itself, before or around our handlers
 * (input-validation failure, unknown or disabled tool), are returned by McpServer as a tool result
 * `{content:[text], isError:true}` built by its `createToolError`. We replace that builder so those
 * results use the same envelope as ours, with the mode marker and no payment/settlement status:
 * `{ok:false, mode, code:"INVALID_ARGUMENTS"|"TOOL_ERROR", message, retryable:false}`. Protocol
 * semantics are unchanged (still a CallToolResult with isError:true, not a JSON-RPC error).
 * `createToolError` is an SDK internal (TS-private) of @modelcontextprotocol/sdk 1.32.3, pinned
 * exactly in package.json; if it is missing the server refuses to start (fail closed), and
 * lifecycle.test.ts checks the wrapped shape on every tool.
 */
function wrapSdkToolErrors(server: McpServer, mode: string, redactor: Redactor) {
  const s = server as unknown as { createToolError?: (msg: string) => unknown };
  if (typeof s.createToolError !== "function")
    throw new Error("MCP SDK changed: createToolError is missing; refusing to serve tool errors without the mode marker");
  s.createToolError = (msg: string) => {
    const envelope = {
      ok: false,
      mode,
      code: /Input validation error/.test(String(msg)) ? "INVALID_ARGUMENTS" : "TOOL_ERROR",
      message: String(msg).slice(0, 1000),
      retryable: false,
    };
    const text = redactor.redact(JSON.stringify(envelope));
    return { content: [{ type: "text" as const, text }], structuredContent: JSON.parse(text) as Record<string, unknown>, isError: true };
  };
}

export function createMcpServer(
  agent: RentalAgent,
  opts: { capability: Capability; mode: PaymentMode; log: Logger; redactor: Redactor; lifecycle?: RentalLifecycle },
) {
  const mode = modeMarkerOf(opts.mode);
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: serverInstructions(mode) });
  wrapSdkToolErrors(server, mode, opts.redactor);

  const respond = async (tool: string, fn: () => Promise<unknown>) => {
    let envelope: Record<string, unknown>;
    let isError = false;
    try {
      envelope = { ok: true, mode, data: await fn() };
    } catch (e) {
      isError = true;
      if (e instanceof ToolError) {
        envelope = {
          ok: false,
          mode,
          code: e.code,
          message: e.message,
          retryable: e.retryable,
          ...(e.details ? { details: e.details } : {}),
        };
      } else {
        opts.log.warn("tool.internal_error", { tool, error: (e as Error)?.name ?? "Error" });
        envelope = { ok: false, mode, code: "INTERNAL", message: "internal error", retryable: false };
      }
    }
    const text = opts.redactor.redact(JSON.stringify(envelope));
    return { content: [{ type: "text" as const, text }], structuredContent: JSON.parse(text) as Record<string, unknown>, isError };
  };

  server.registerTool(
    "list_resources",
    {
      description: "List rentable resources with price options and current availability. Read-only.",
      inputSchema: { type: z.string().max(64).optional(), availableOnly: z.boolean().optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ type, availableOnly }) =>
      respond("list_resources", async () =>
        (await agent.listResources()).filter((r) => (type ? r.type === type : true) && (availableOnly ? r.available : true)),
      ),
  );

  server.registerTool(
    "get_resource",
    {
      description: "Get one resource: prices, payment asset, payTo, hold time, refund policy (none) and operations. Read-only.",
      inputSchema: { resourceId: id },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ resourceId }) => respond("get_resource", () => agent.getResource(resourceId)),
  );

  server.registerTool(
    "get_rental",
    {
      description: "Get the status and payment evidence of a rental this MCP reserved. The stored credential is attached automatically.",
      inputSchema: { rentalId: id },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ rentalId }) => respond("get_rental", () => agent.getRental(rentalId)),
  );

  if (opts.capability === "reserve") {
    server.registerTool(
      "reserve_resource",
      {
        description:
          "Place a short HOLD on a resource (no payment, no signing). requestId is YOUR stable id for this reservation: " +
          "reuse it to retry or to fetch the result after an interruption (same requestId + same arguments always return " +
          "the same reservation); use a NEW requestId for a new reservation. Same requestId with other arguments → CONFLICT.",
        inputSchema: {
          requestId: z
            .string()
            .min(8)
            .max(128)
            .regex(/^[A-Za-z0-9_.:-]+$/),
          resourceId: id,
          durationSec: z.number().int().positive().max(86_400),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async ({ requestId, resourceId, durationSec }) =>
        respond("reserve_resource", () => agent.reserve(requestId, resourceId, durationSec)),
    );
  }

  // Task 005.6: lifecycle tools, registered only when a payment-capable lifecycle is configured.
  // Responses carry ids and states only; access tokens, renterKeys and signed bytes stay local.
  const lc = opts.lifecycle;
  if (opts.capability === "reserve" && lc) {
    server.registerTool(
      "activate_rental",
      {
        description:
          "Pay for and activate a rental this MCP reserved. Payment goes through the local spending policy and guarded signer; " +
          "the access token is kept locally and never returned. Idempotent per rentalId: repeating the call never pays twice. " +
          "PAYMENT_PENDING means the outcome is unknown: call again later with the same rentalId (the same transaction is reused).",
        inputSchema: { rentalId: id },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async ({ rentalId }) => respond("activate_rental", () => lc.activate(rentalId)),
    );
    server.registerTool(
      "operate_device",
      {
        description:
          "Run an operation on the device of an ACTIVE rental. The stored access token is attached automatically. " +
          'For a composite rental name the component path, e.g. "event/av/power_on".',
        inputSchema: {
          rentalId: id,
          // Task 010.2: a composite routes "<role>/<operation>" (nested: "<role>/<role>/<operation>").
          // Segments keep the earlier charset; "/" only between non-empty segments. Sent in the JSON
          // body only (never in a URL path), so it cannot change the request target.
          operation: z.string().min(1).max(64).regex(OPERATION_RE),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      async ({ rentalId, operation }) => respond("operate_device", () => lc.operate(rentalId, operation)),
    );
    server.registerTool(
      "release_rental",
      {
        description: "End an active rental early (no refund). Idempotent: repeating the call returns the same result.",
        inputSchema: { rentalId: id },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      },
      async ({ rentalId }) => respond("release_rental", () => lc.release(rentalId)),
    );
  }
  return server;
}
