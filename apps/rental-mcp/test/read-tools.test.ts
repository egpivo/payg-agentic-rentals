// Task 011 Phase 1A: the four read-only MCP tools over the REAL stdio binary, against a stub
// provider whose answers the test controls (shapes the real topology cannot easily produce:
// legacy evidence, chain evidence in MOCK mode, invalid composition, provider down). Also: MCP
// contract (outputSchema, readOnlyHint, Effects), GET-only traffic, policy summary without the raw
// policy, and no credentials in any output.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { describe, test } from "node:test";
import { call, startHttp, startMcp, tempHome } from "./helpers.ts";

const RESERVE = { PAYG_PAYMENT_MODE: "mock", PAYG_MCP_CAPABILITY: "reserve", PAYG_DEVICE_URL: "http://127.0.0.1:9" } as const;
const ASSET = { network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe", asaId: "10458941", decimals: 6 };

type Behaviour = {
  view?: (id: string) => { status: number; body: unknown } | "drop";
  composition?: (id: string) => { status: number; body: unknown } | "drop";
};

/** Stub provider: POST /rentals reserves (so the MCP stores a credential); GETs follow `b`. */
async function stubProvider(b: Behaviour) {
  const seen: { method: string; path: string; renterKey: string | null }[] = [];
  let n = 0;
  const srv = await startHttp(async (req: IncomingMessage, res: ServerResponse) => {
    seen.push({ method: req.method ?? "", path: req.url ?? "", renterKey: (req.headers["x-renter-key"] as string) ?? null });
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "POST" && req.url === "/rentals") {
      req.resume();
      return send(201, { rentalId: `rnt_${++n}`, state: "HELD", amount: "50000", payTo: "PAYTO", asset: ASSET, holdUntil: 4_000_000_000 });
    }
    const m = /^\/rentals\/([^/]+)(\/composition)?$/.exec(req.url ?? "");
    if (req.method === "GET" && m) {
      const r = m[2] ? b.composition?.(m[1]) : b.view?.(m[1]);
      if (r === "drop") return req.socket.destroy();
      if (r) return send(r.status, r.body);
    }
    send(404, { error: "NOT_FOUND" });
  });
  return { ...srv, seen };
}

const view = (id: string, extra: Record<string, unknown> = {}, payments: unknown[] = []) => ({
  mode: "MOCK",
  rentalId: id,
  resourceId: "dev-scope-01",
  state: "ACTIVE",
  payer: "PAYER",
  amount: "50000",
  holdUntil: 100,
  activatedAt: 90,
  exclusiveUntil: 4_000_000_000,
  endedAt: null,
  endReason: null,
  payments,
  attestation: { source: "provider", onChain: false },
  ...extra,
});
const payment = (evidenceSource: string | null, extra: Record<string, unknown> = {}) => ({
  kind: "activation",
  txId: "MOCKTX",
  status: "confirmed",
  payer: "PAYER",
  payTo: "PAYTO",
  asaId: "10458941",
  amount: "50000",
  network: ASSET.network,
  confirmedRound: null,
  settledAt: 95,
  evidenceSource,
  explorerUrl: null,
  ...extra,
});

async function withMcp(
  b: Behaviour,
  fn: (m: Awaited<ReturnType<typeof startMcp>>, ctx: { home: string; url: string; rentalId: string; seen: any[] }) => Promise<void>,
) {
  const p = await stubProvider(b);
  const home = tempHome();
  const m = await startMcp({ ...RESERVE, PAYG_PROVIDER_URL: p.url, PAYG_MCP_HOME: home });
  try {
    const r = await call(m, "reserve_resource", { requestId: "req-read-0001", resourceId: "dev-scope-01", durationSec: 300 });
    assert.equal(r.env.ok, true, JSON.stringify(r.env));
    await fn(m, { home, url: p.url, rentalId: r.env.data.rentalId, seen: p.seen });
  } finally {
    await m.close();
    await p.close();
  }
}

const secretsOf = (home: string) => JSON.parse(readFileSync(join(home, "secrets.json"), "utf8"));
const noCredentials = (home: string, text: string) => {
  for (const r of secretsOf(home).reservations) assert.ok(!text.includes(r.renterKey), "renterKey never in output");
};

describe("Task 011 Phase 1A: read-only MCP tools (stdio)", () => {
  test("contract: four tools with outputSchema, readOnlyHint, non-destructive, Effects described", async () => {
    await withMcp({}, async (m) => {
      const tools = (await m.client.listTools()).tools;
      for (const name of ["list_rentals", "get_composition", "get_payment_evidence", "get_policy"]) {
        const t = tools.find((x) => x.name === name);
        assert.ok(t, name);
        assert.ok(t.outputSchema, `${name}: outputSchema`);
        assert.equal(t.annotations?.readOnlyHint, true, `${name}: readOnlyHint`);
        assert.equal(t.annotations?.destructiveHint, false);
        assert.match(t.description ?? "", /Effects: none/);
        assert.ok(t.inputSchema);
      }
    });
  });

  test("primitive rental: single-node composition; legacy evidence passed through as legacy_unlabeled; GET only", async () => {
    await withMcp({ view: (id) => ({ status: 200, body: view(id, {}, [payment("legacy_unlabeled")]) }) }, async (m, ctx) => {
      const before = ctx.seen.length;
      const c = await call(m, "get_composition", { rentalId: ctx.rentalId });
      assert.equal(c.env.ok, true, JSON.stringify(c.env));
      assert.equal(c.env.mode, "MOCK");
      assert.equal(c.env.data.root.kind, "primitive");
      assert.equal(c.env.data.root.children.length, 0);
      assert.equal(c.env.data.root.rentalStatus, "ACTIVE");
      assert.equal(c.env.data.refund, null);
      const raw = (await m.client.callTool({ name: "get_composition", arguments: { rentalId: ctx.rentalId } })) as any;
      assert.deepEqual(raw.structuredContent, JSON.parse(raw.content[0].text), "structuredContent = text fallback");
      const e = await call(m, "get_payment_evidence", { rentalId: ctx.rentalId });
      assert.equal(e.env.ok, true, JSON.stringify(e.env));
      assert.equal(e.env.data.provider.payments[0].evidenceSource, "legacy_unlabeled");
      assert.deepEqual(e.env.data.customer, [], "no payment in this home's journal");
      assert.equal(e.env.data.refund.stage, null);
      const l = await call(m, "list_rentals", {});
      assert.equal(l.env.data.items[0].category, "active");
      for (const s of ctx.seen.slice(before)) assert.equal(s.method, "GET", `read tools send GET only (${s.method} ${s.path})`);
      noCredentials(ctx.home, JSON.stringify([c.env, e.env, l.env]));
    });
  });

  test("MOCK mode: chain evidence or an explorer link from the provider is refused, not relayed", async () => {
    await withMcp(
      {
        view: (id) => ({
          status: 200,
          body: view(id, {}, [payment("chain", { confirmedRound: 123, explorerUrl: "https://lora.algokit.io/x" })]),
        }),
      },
      async (m, ctx) => {
        for (const tool of ["get_composition", "get_payment_evidence"]) {
          const r = await call(m, tool, { rentalId: ctx.rentalId });
          assert.equal(r.env.code, "EVIDENCE_MODE_MISMATCH", tool);
          assert.ok(!JSON.stringify(r.env).includes("lora.algokit.io"));
        }
      },
    );
  });

  test("invalid composition from a composite provider → INVALID_UPSTREAM_RESPONSE (nothing relayed)", async () => {
    await withMcp(
      {
        view: (id) => ({ status: 200, body: view(id, { composite: { state: "ACTIVE" } }) }),
        composition: () => ({ status: 200, body: { schemaVersion: 1, mode: "MOCK", rentalId: "x", root: { injected: "<script>" } } }),
      },
      async (m, ctx) => {
        const r = await call(m, "get_composition", { rentalId: ctx.rentalId });
        assert.equal(r.env.ok, false);
        assert.equal(r.env.code, "INVALID_UPSTREAM_RESPONSE");
        assert.ok(!JSON.stringify(r.env).includes("<script>"));
      },
    );
  });

  test("provider down: list_rentals shows UNKNOWN (never active); get_composition fails retryable", async () => {
    await withMcp({ view: () => "drop" }, async (m, ctx) => {
      const l = await call(m, "list_rentals", {});
      assert.equal(l.env.ok, true);
      assert.equal(l.env.data.items[0].category, "unknown");
      assert.equal(l.env.data.items[0].freshness, "UNKNOWN");
      assert.equal(l.env.data.items[0].state, null);
      const c = await call(m, "get_composition", { rentalId: ctx.rentalId });
      assert.equal(c.env.ok, false);
      assert.equal(c.env.retryable, true);
    });
  });

  test("refund stages from a composite: owed → REFUND_DUE, owed while REFUND_PENDING / submitted → REFUND_PENDING, refunded → REFUNDED", async () => {
    let comp: Record<string, unknown> = {};
    await withMcp(
      { view: (id) => ({ status: 200, body: view(id, { state: undefined, error: "REFUND_OWED", composite: comp }) }) },
      async (m, ctx) => {
        const stage = async (c: Record<string, unknown>) => {
          comp = c;
          const r = await call(m, "get_payment_evidence", { rentalId: ctx.rentalId });
          assert.equal(r.env.ok, true, JSON.stringify(r.env));
          return r.env.data.refund.stage;
        };
        assert.equal(await stage({ state: "REFUND_DUE", refund: { status: "owed" } }), "REFUND_DUE");
        assert.equal(await stage({ state: "REFUND_PENDING", refund: { status: "owed" } }), "REFUND_PENDING");
        assert.equal(await stage({ state: "REFUND_PENDING", refund: { status: "submitted" } }), "REFUND_PENDING");
        assert.equal(await stage({ state: "REFUNDED", refund: { status: "refunded" } }), "REFUNDED");
        comp = { state: "REFUND_DUE", refund: { status: "owed" } };
        const l = await call(m, "list_rentals", { category: "refund" });
        assert.equal(l.env.data.items.length, 1);
      },
    );
  });

  test("get_policy: missing → POLICY_MISSING; configured → limits and counts only; provider not allowed named", async () => {
    await withMcp({}, async (m, ctx) => {
      const a = await call(m, "get_policy", {});
      assert.equal(a.env.ok, true);
      assert.equal(a.env.data.policy, "missing");
      assert.equal(a.env.data.paymentsAllowed, false);
      assert.ok(a.env.data.reasons.includes("POLICY_MISSING"));
      const policy = {
        version: 1,
        maxPerTx: "100000",
        maxPerSession: "200000",
        maxPerDay: "300000",
        allowedProviders: ["http://127.0.0.1:1"],
        allowedRecipients: ["SECRETRECIPIENTADDRESSXYZ"],
        allowedAssets: [{ network: ASSET.network, asaId: ASSET.asaId }],
        allowedNetworks: [ASSET.network],
      };
      writeFileSync(join(ctx.home, "policy.json"), JSON.stringify(policy), { mode: 0o600 });
      const b = await call(m, "get_policy", {});
      assert.equal(b.env.data.policy, "configured");
      assert.deepEqual(b.env.data.limits, { maxPerTx: "100000", maxPerSession: "200000", maxPerDay: "300000" });
      assert.deepEqual(b.env.data.reasons, ["PROVIDER_NOT_ALLOWED"]);
      assert.equal(b.env.data.allows.recipients, 1);
      assert.ok(!JSON.stringify(b.env).includes("SECRETRECIPIENTADDRESSXYZ"), "allow-lists are counts, not contents");
      writeFileSync(join(ctx.home, "policy.json"), JSON.stringify({ ...policy, allowedProviders: [ctx.url] }), { mode: 0o600 });
      const c = await call(m, "get_policy", {});
      assert.equal(c.env.data.paymentsAllowed, true);
      assert.deepEqual(c.env.data.reasons, []);
      // never created or changed by the tool
      assert.equal(JSON.parse(readFileSync(join(ctx.home, "policy.json"), "utf8")).allowedProviders[0], ctx.url);
    });
  });

  test("another MCP home cannot read my rental (NO_CREDENTIAL) and lists nothing", async () => {
    await withMcp({ view: (id) => ({ status: 200, body: view(id) }) }, async (_m, ctx) => {
      const m2 = await startMcp({ ...RESERVE, PAYG_PROVIDER_URL: ctx.url, PAYG_MCP_HOME: tempHome() });
      try {
        for (const tool of ["get_composition", "get_payment_evidence"]) {
          const r = await call(m2, tool, { rentalId: ctx.rentalId });
          assert.equal(r.env.code, "NO_CREDENTIAL", tool);
        }
        assert.deepEqual((await call(m2, "list_rentals", {})).env.data.items, []);
      } finally {
        await m2.close();
      }
    });
  });
});
