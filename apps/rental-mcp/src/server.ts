// MCP tool surface (docs/architecture/agent-provider-interaction.md §2), Task 005.2 subset:
// list_resources, get_resource, get_rental (rental_readonly) + reserve_resource (opt-in).
// Envelope: {ok:true, mode, data} | {ok:false, mode, code, message, retryable, details?}; mode is the
// Task 011.0 marker ("MOCK" until Gate E1). Every response
// text passes through the redactor; renterKeys are never part of any output.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CompositionNodeSchema, RefundView } from "@payg/rental-domain";
import { z } from "zod";
import type { Capability, PaymentMode } from "./config.ts";
import type { RentalLifecycle } from "./lifecycle.ts";
import type { Logger, Redactor } from "./log.ts";
import { RENTAL_CATEGORIES, type RentalReader } from "./read-tools.ts";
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

/** Task 011.0: the mode marker on every tool result. Task 014A: live is always Algorand TestNet. */
export type ModeMarker = "MOCK" | "TESTNET";
export const modeMarkerOf = (m: PaymentMode): ModeMarker => (m === "live" ? "TESTNET" : "MOCK");

export const serverInstructions = (mode: string) =>
  mode === "MOCK"
    ? "PAYG rental MCP in MOCK mode. Payments are SIMULATED: signing uses an ephemeral mock key, settlement goes to a " +
      "local mock facilitator, and no transaction is sent to any blockchain. Evidence in results (txId, payments) is a " +
      'mock settlement record, not on-chain proof; every result carries "mode":"MOCK". Payments are gated by the ' +
      "owner's local spending policy (policy.json in the MCP home); a denial names the policy reason (e.g. POLICY_MISSING), " +
      "and only the owner can change the policy. When you tell the user about a price, payment, settlement, evidence or " +
      'refund, say it is MOCK (simulated), e.g. "0.2 (MOCK)"; never present it as a real or on-chain payment. Explain ' +
      "states in plain words (the payg-rentals skill has the vocabulary) instead of pasting raw JSON."
    : mode === "TESTNET"
      ? "PAYG rental MCP in TESTNET mode. Payments are REAL transactions on the Algorand TestNet with TestNet USDC " +
        "(test funds with no monetary value), signed with the owner's TestNet account (held by the operator, never by the agent) and gated by the owner's " +
        'spending policy. Never MainNet. Every result carries "mode":"TESTNET". A payment counts as settled on TestNet ' +
        'only when its settlement label is "testnet" (provider-confirmed AND independently found on the TestNet indexer); ' +
        "anything else is pending or unverified. Say TestNet whenever you mention a payment, and never call it real money. " +
        "Refunds are recorded obligations only; no refund is ever sent."
      : `PAYG rental MCP in ${mode} mode. Every result carries "mode":"${mode}".`;

// Task 011.0: errors the MCP SDK produces itself (input validation before the handler runs, unknown
// or disabled tool, JSON-RPC errors) are the SDK's own results and carry NO mode marker. That is a
// documented limitation; they never contain payment or settlement status. No SDK internals are used.
export function createMcpServer(
  agent: RentalAgent,
  opts: {
    capability: Capability;
    mode: PaymentMode;
    log: Logger;
    redactor: Redactor;
    lifecycle?: RentalLifecycle;
    /** Task 011 Phase 1A: read-only visibility tools (registered when given). */
    reader?: RentalReader;
  },
) {
  const mode = modeMarkerOf(opts.mode);
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: serverInstructions(mode) });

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

  // Task 011 Phase 1A: read-only visibility tools. Effects: none. They read this MCP home's own
  // records and GET the provider with the stored credential; they never reserve, pay, sign,
  // rotate tokens, release, refund, recover or change the policy (read-tools.ts).
  const rd = opts.reader;
  if (rd) {
    const envelope = <T extends z.ZodTypeAny>(data: T) => ({
      ok: z.boolean(),
      mode: z.string(),
      data: data.optional(),
      code: z.string().optional(),
      message: z.string().optional(),
      retryable: z.boolean().optional(),
      details: z.record(z.string(), z.unknown()).optional(),
    });
    const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
    server.registerTool(
      "list_rentals",
      {
        title: "List my rentals",
        description:
          "List the rentals this MCP home reserved, newest first, with a category read live from the provider: " +
          "active, pending (held / settling / outcome unknown), ended, refund (owed / submitted / refunded), refused, " +
          "or unknown (the provider did not answer: nothing is assumed). Filter by category; page with nextCursor. " +
          "Effects: none (read-only; no payment, signing, token or policy change).",
        inputSchema: {
          category: z.enum(RENTAL_CATEGORIES).optional(),
          limit: z.number().int().min(1).max(50).optional(),
          cursor: z
            .string()
            .min(1)
            .max(128)
            .regex(/^[A-Za-z0-9_.:-]+$/)
            .optional(),
        },
        outputSchema: envelope(
          z.object({
            schemaVersion: z.number(),
            items: z.array(z.object({ rentalId: z.string().nullable(), category: z.string(), freshness: z.string() }).passthrough()),
            nextCursor: z.string().nullable(),
            counts: z.record(z.string(), z.number()),
          }),
        ),
        annotations: RO,
      },
      async (q) => respond("list_rentals", () => rd.listRentals(q)),
    );
    server.registerTool(
      "get_composition",
      {
        title: "Rental composition tree",
        description:
          "The recursive tree of a rental: for a composite, every declared component, whether it was actually acquired, " +
          "its provider state read now (LIVE), or the last stored observation (STALE), or UNKNOWN, plus release obligations; " +
          "a primitive rental is a single node. A component that could not be read is never reported ACTIVE. " +
          "Effects: none (read-only).",
        inputSchema: { rentalId: id },
        outputSchema: envelope(
          z.object({
            schemaVersion: z.number(),
            rentalId: z.string(),
            root: CompositionNodeSchema,
            refund: RefundView.nullable(),
            summary: z.object({
              leaves: z.number(),
              activeLive: z.number(),
              notConfirmed: z.number(),
              providers: z.object({ total: z.number(), composite: z.number(), primitive: z.number(), unidentified: z.number() }),
            }),
          }),
        ),
        annotations: RO,
      },
      async ({ rentalId }) => respond("get_composition", () => rd.getComposition(rentalId)),
    );
    server.registerTool(
      "get_payment_evidence",
      {
        title: "Payment evidence",
        description:
          "Payment evidence for one of my rentals: this MCP's own payment journal (settlement label mock | mock_pending | " +
          "none | unlabeled; only 'mock' is a confirmed MOCK settlement — intent, signed or submitted is NOT confirmed), the " +
          "provider's record (evidenceSource mock | legacy_unlabeled | null) and the refund stage (REFUND_DUE / REFUND_PENDING / " +
          "REFUNDED). MOCK: no blockchain round or explorer link exists. Effects: none (read-only).",
        inputSchema: { rentalId: id },
        outputSchema: envelope(
          z.object({
            schemaVersion: z.number(),
            rentalId: z.string(),
            customer: z.array(z.object({ paymentId: z.string(), state: z.string(), settlement: z.string() }).passthrough()),
            provider: z.object({ freshness: z.string(), payments: z.array(z.record(z.string(), z.unknown())) }).passthrough(),
            refund: z.object({ status: z.string().nullable(), compositeState: z.string().nullable(), stage: z.string().nullable() }),
            note: z.string(),
          }),
        ),
        annotations: RO,
      },
      async ({ rentalId }) => respond("get_payment_evidence", () => rd.getPaymentEvidence(rentalId)),
    );
    server.registerTool(
      "get_policy",
      {
        title: "Spending policy summary",
        description:
          "A summary of the owner's local spending policy: whether one is configured, whether payments are currently " +
          "allowed and why not (e.g. POLICY_MISSING, PROVIDER_NOT_ALLOWED, READ_ONLY_CAPABILITY), and the per-transaction, " +
          "per-session and per-day limits. Allow-lists are summarized as counts. Effects: none (read-only; the policy is " +
          "never created or changed by a tool).",
        inputSchema: {},
        outputSchema: envelope(
          z.object({
            schemaVersion: z.number(),
            policy: z.enum(["configured", "missing", "unreadable"]),
            paymentsAllowed: z.boolean(),
            reasons: z.array(z.string()),
            capability: z.string(),
            limits: z.object({ maxPerTx: z.string(), maxPerSession: z.string(), maxPerDay: z.string() }).nullable(),
            allows: z.record(z.string(), z.union([z.boolean(), z.number()])).nullable(),
            note: z.string(),
          }),
        ),
        annotations: RO,
      },
      async () => respond("get_policy", () => rd.getPolicy()),
    );
  }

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
