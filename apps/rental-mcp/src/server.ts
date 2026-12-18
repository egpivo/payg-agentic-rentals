// MCP tool surface (docs/architecture/agent-provider-interaction.md §2), Task 005.2 subset:
// list_resources, get_resource, get_rental (rental_readonly) + reserve_resource (opt-in).
// Envelope: {ok:true, data} | {ok:false, code, message, retryable, details?}. Every response
// text passes through the redactor; renterKeys are never part of any output.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Capability } from "./config.ts";
import type { Logger, Redactor } from "./log.ts";
import { type RentalAgent, ToolError } from "./reservations.ts";

export const SERVER_NAME = "payg-rental";
export const SERVER_VERSION = "0.1.0";

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/);

export function createMcpServer(agent: RentalAgent, opts: { capability: Capability; log: Logger; redactor: Redactor }) {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  const respond = async (tool: string, fn: () => Promise<unknown>) => {
    let envelope: Record<string, unknown>;
    let isError = false;
    try {
      envelope = { ok: true, data: await fn() };
    } catch (e) {
      isError = true;
      if (e instanceof ToolError) {
        envelope = { ok: false, code: e.code, message: e.message, retryable: e.retryable, ...(e.details ? { details: e.details } : {}) };
      } else {
        opts.log.warn("tool.internal_error", { tool, error: (e as Error)?.name ?? "Error" });
        envelope = { ok: false, code: "INTERNAL", message: "internal error", retryable: false };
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
  return server;
}
