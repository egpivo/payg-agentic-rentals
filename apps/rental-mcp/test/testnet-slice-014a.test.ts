// Task 014A (Phase A, OFFLINE): the TestNet vertical slice wiring, verified without any network.
//
// - The Gate E1 code lock (ack pinned to the approved procedure document).
// - MCP live configuration: refusals and the accepted shape.
// - The live network guard (loopback + exact algod/indexer hosts).
// - The "testnet" settlement label (needs provider confirmation AND an independent indexer hit).
// - Provider TestNet settlement endpoints and the second ack check in createProviderInstance.
// - A stubbed TestNet end-to-end slice: a REAL encrypted keystore (never funded, never on any
//   network) → KeystoreSigningBackend behind GuardedSigner → real provider (SQLite) in "testnet"
//   settlement mode with a mock facilitator/chain → ACTIVE → operate → release, with algod and the
//   indexer answered by an injected fetch stub. Then a lost activation response and a "process
//   restart": recovered by txId, exactly one signature, never re-signed.
// Nothing here opens a non-loopback socket: algod/indexer are a fetch stub, the provider and device
// are 127.0.0.1 servers.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ALGORAND_TESTNET, checkLiveAck, GATE_E1_ACK, GATE_E1_PROCEDURE_SHA256, USDC_TESTNET_ASA } from "@payg/rental-domain";
import { createProviderInstance, providerSettlementEndpoints, SettlementConfigError } from "@payg/rental-server";
import { createDeviceApp, DEFAULT_DEVICES } from "../../device-sim/src/app.ts";
import { captureLogger, FakeClock, INTROSPECT_SECRET, MockChain, MockFacilitator, makeHarness } from "../../rental-server/test/helpers.ts";
import { settlementLabel } from "../src/cli/settlement-label.ts";
import { ConfigError, loadConfig, type McpConfig } from "../src/config.ts";
import { activationPaymentId } from "../src/lifecycle.ts";
import { Redactor, stderrLogger } from "../src/log.ts";
import { addressOfSeed, encryptSeed, unlockKeystore } from "../src/payments/index.ts";
import { ProviderClient } from "../src/provider-client.ts";
import { RentalReader } from "../src/read-tools.ts";
import { RentalAgent } from "../src/reservations.ts";
import { createLivePaymentRuntime, liveAllowedHosts } from "../src/runtime/live-runtime.ts";
import { allowListFetch, allowListPredicate, NetworkRefused } from "../src/runtime/network-guard.ts";
import { SecretsStore } from "../src/secrets-store.ts";
import { createMcpServer, modeMarkerOf } from "../src/server.ts";
import { call, type McpProc, privateTempDir, ROOT, tempHome } from "./helpers.ts";

const GENESIS = "SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=";
const MAINNET_GENESIS = "wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=";
const ALGOD = "https://algod.testnet.example";
const INDEXER = "https://indexer.testnet.example";
const PASS = Buffer.from("correct horse battery staple 014a");

// ------------------------------------------------------------------ Gate E1 code lock
describe("Task 014A: Gate E1 ack", () => {
  test("the ack constant is pinned to the SHA-256 of the approved procedure document", () => {
    const doc = readFileSync(join(ROOT, "docs/operations/testnet-live-procedure.md"));
    assert.equal(GATE_E1_PROCEDURE_SHA256, createHash("sha256").update(doc).digest("hex"));
    assert.equal(GATE_E1_ACK, `gate-e1:testnet:${GATE_E1_PROCEDURE_SHA256.slice(0, 16)}`);
  });
  test("checkLiveAck: missing / wrong / exact", () => {
    assert.deepEqual(checkLiveAck(undefined), { ok: false, code: "LIVE_ACK_REQUIRED" });
    assert.deepEqual(checkLiveAck("  "), { ok: false, code: "LIVE_ACK_REQUIRED" });
    assert.deepEqual(checkLiveAck("gate-e1:testnet:0000000000000000"), { ok: false, code: "LIVE_ACK_MISMATCH" });
    assert.deepEqual(checkLiveAck(`${GATE_E1_ACK.slice(0, -1)}x`), { ok: false, code: "LIVE_ACK_MISMATCH" });
    assert.deepEqual(checkLiveAck(GATE_E1_ACK), { ok: true });
  });
});

// ------------------------------------------------------------------ MCP live configuration
describe("Task 014A: MCP live configuration", () => {
  const payer = addressOfSeed(Buffer.alloc(32, 7));
  const base = {
    PAYG_PAYMENT_MODE: "live",
    PAYG_LIVE_ACK: GATE_E1_ACK,
    PAYG_PROVIDER_URL: "http://127.0.0.1:8402",
    PAYG_DEVICE_URL: "http://127.0.0.1:8403",
    PAYG_MCP_CAPABILITY: "reserve",
    PAYG_MCP_HOME: "/tmp/payg-014a-home",
    PAYG_ALGOD_URL: ALGOD,
    PAYG_INDEXER_URL: INDEXER,
    PAYG_KEYSTORE: "/tmp/payg-014a/testnet.keystore.json",
    PAYG_PAYER_ADDRESS: payer,
    PAYG_UNLOCK_FIFO: "/tmp/payg-014a/unlock.fifo",
  };
  const code = (env: Record<string, string | undefined>) => {
    try {
      loadConfig(env as NodeJS.ProcessEnv);
      return "OK";
    } catch (e) {
      assert.ok(e instanceof ConfigError, String(e));
      return e.code;
    }
  };

  test("refusals: no ack, wrong ack, readonly, non-https or missing chain URLs, keystore, payer, unlock channel, non-loopback provider", () => {
    const cases: [Record<string, string | undefined>, string][] = [
      [{ ...base, PAYG_LIVE_ACK: undefined }, "LIVE_MODE_NOT_AUTHORIZED"],
      [{ ...base, PAYG_LIVE_ACK: "yes" }, "LIVE_MODE_NOT_AUTHORIZED"],
      [{ ...base, PAYG_MCP_CAPABILITY: "readonly" }, "LIVE_REQUIRES_RESERVE"],
      [{ ...base, PAYG_ALGOD_URL: undefined }, "PAYG_ALGOD_URL_REQUIRED"],
      [{ ...base, PAYG_ALGOD_URL: "http://127.0.0.1:4001" }, "PAYG_ALGOD_URL_NOT_HTTPS"],
      [{ ...base, PAYG_INDEXER_URL: "http://indexer.example" }, "CONFIG_INVALID"],
      [{ ...base, PAYG_INDEXER_URL: "https://user:pw@indexer.example" }, "CONFIG_INVALID"],
      [{ ...base, PAYG_KEYSTORE: "relative/ks.json" }, "KEYSTORE_PATH_REQUIRED"],
      [{ ...base, PAYG_PAYER_ADDRESS: undefined }, "PAYER_ADDRESS_REQUIRED"],
      [{ ...base, PAYG_PAYER_ADDRESS: "NOTANADDRESS" }, "PAYER_ADDRESS_REQUIRED"],
      [{ ...base, PAYG_UNLOCK_FIFO: undefined }, "UNLOCK_CHANNEL_REQUIRED"],
      [{ ...base, PAYG_UNLOCK_FD: "4" }, "UNLOCK_CHANNEL_AMBIGUOUS"],
      [{ ...base, PAYG_UNLOCK_FIFO: undefined, PAYG_UNLOCK_FD: "1" }, "UNLOCK_FD_INVALID"],
      [{ ...base, PAYG_UNLOCK_FIFO: "relative.fifo" }, "UNLOCK_FIFO_INVALID"],
      [{ ...base, PAYG_PROVIDER_URL: "https://provider.example" }, "PROVIDER_NOT_LOOPBACK"],
      [{ ...base, PAYG_PAYMENT_MODE: "mainnet" }, "PAYMENT_MODE_INVALID"],
    ];
    for (const [env, want] of cases) assert.equal(code(env), want, JSON.stringify(env));
  });

  test("accepted: live settings carry only paths/URLs (never a key or passphrase); payer is declared", () => {
    const cfg = loadConfig(base as NodeJS.ProcessEnv);
    assert.equal(cfg.paymentMode, "live");
    assert.equal(cfg.payer, payer);
    assert.deepEqual(cfg.live, {
      algodUrl: ALGOD,
      indexerUrl: INDEXER,
      keystorePath: base.PAYG_KEYSTORE,
      payerAddress: payer,
      unlock: { kind: "fifo", path: base.PAYG_UNLOCK_FIFO },
    });
    assert.deepEqual(loadConfig({ ...base, PAYG_UNLOCK_FIFO: undefined, PAYG_UNLOCK_FD: "3" } as NodeJS.ProcessEnv).live?.unlock, {
      kind: "fd",
      fd: 3,
    });
    assert.equal(modeMarkerOf("live"), "TESTNET");
    assert.equal(modeMarkerOf("mock"), "MOCK");
    assert.deepEqual(liveAllowedHosts(cfg.live!), ["algod.testnet.example", "indexer.testnet.example"]);
  });

  test("mock mode is unchanged: PAYG_PAYER_ADDRESS still refused, no live settings", () => {
    const mock = { ...base, PAYG_PAYMENT_MODE: "mock", PAYG_LIVE_ACK: undefined };
    assert.equal(code(mock), "PAYER_ADDRESS_NOT_ALLOWED");
    const cfg = loadConfig({ ...mock, PAYG_PAYER_ADDRESS: undefined } as NodeJS.ProcessEnv);
    assert.equal(cfg.live, undefined);
  });
});

// ------------------------------------------------------------------ network guard
describe("Task 014A: live network guard (no socket is opened)", () => {
  test("allows loopback and the exact algod/indexer hosts; refuses everything else before fetch runs", async () => {
    const allowed = allowListPredicate(["algod.testnet.example", "indexer.testnet.example"]);
    for (const h of ["127.0.0.1", "localhost", "::1", "algod.testnet.example", "INDEXER.testnet.example"])
      assert.equal(allowed(h), true, h);
    for (const h of [
      "facilitator.goplausible.xyz",
      "evil.algod.testnet.example",
      "algod.testnet.example.evil",
      "10.0.0.1",
      "mainnet-api.algonode.cloud",
    ])
      assert.equal(allowed(h), false, h);
    const seen: string[] = [];
    const inner = (async (u: string) => {
      seen.push(String(u));
      return new Response("{}");
    }) as unknown as typeof fetch;
    const refused: string[] = [];
    const f = allowListFetch(inner, ["algod.testnet.example"], (h) => refused.push(h));
    await f("https://algod.testnet.example/versions");
    await assert.rejects(
      f("https://facilitator.goplausible.xyz/supported"),
      (e: unknown) => e instanceof NetworkRefused && e.code === "LIVE_NETWORK_REFUSED",
    );
    await assert.rejects(f("ftp://algod.testnet.example/"), NetworkRefused);
    assert.deepEqual(seen, ["https://algod.testnet.example/versions"]);
    assert.deepEqual(refused, ["facilitator.goplausible.xyz", "algod.testnet.example"]);
  });
});

// ------------------------------------------------------------------ settlement label
describe("Task 014A: testnet settlement label", () => {
  const signed = { signerId: "keystore:ADDR" };
  const confirmed = { state: "confirmed", signature: signed, outcome: { code: "CONFIRMED", evidence: "provider:rnt_1" } };
  test("testnet needs provider confirmation AND an independent chain observation", () => {
    assert.equal(settlementLabel({ ...confirmed, chainPresent: true }), "testnet");
    assert.equal(settlementLabel({ ...confirmed, chainPresent: false }), "testnet_pending");
    assert.equal(settlementLabel(confirmed), "testnet_pending");
    assert.equal(settlementLabel({ ...confirmed, outcome: { code: "CONFIRMED", evidence: null }, chainPresent: true }), "testnet_pending");
    for (const state of ["signed", "submitted", "unknown"])
      assert.equal(settlementLabel({ state, signature: signed, chainPresent: true }), "testnet_pending");
    assert.equal(settlementLabel({ state: "rejected", signature: signed, chainPresent: true }), "none");
    assert.equal(settlementLabel({ state: "authorized", signature: null, chainPresent: true }), "none");
  });
  test("mock and other signers are unchanged; chainPresent never upgrades them", () => {
    const mock = { ...confirmed, signature: { signerId: "mock-ephemeral" } };
    assert.equal(settlementLabel(mock), "mock");
    assert.equal(settlementLabel({ ...mock, chainPresent: true }), "mock");
    assert.equal(settlementLabel({ ...confirmed, signature: { signerId: "other" }, chainPresent: true }), "unlabeled");
  });
});

// ------------------------------------------------------------------ provider endpoints
describe("Task 014A: provider TestNet settlement configuration", () => {
  const net = { FACILITATOR_URL: "https://facilitator.example", ALGOD_URL: ALGOD, INDEXER_URL: INDEXER };
  const refused = (env: Record<string, string | undefined>) => {
    try {
      providerSettlementEndpoints(env as NodeJS.ProcessEnv);
      return "OK";
    } catch (e) {
      assert.ok(e instanceof SettlementConfigError);
      return e.code;
    }
  };
  test("refusals: other values, mainnet, missing/wrong ack, http, loopback, credentials, missing URL", () => {
    const ok = { ...net, PROVIDER_LIVE_SETTLEMENT: "testnet", PROVIDER_LIVE_ACK: GATE_E1_ACK };
    const cases: [Record<string, string | undefined>, string][] = [
      [{ ...ok, PROVIDER_LIVE_SETTLEMENT: "1" }, "LIVE_MODE_NOT_AUTHORIZED"],
      [{ ...ok, PROVIDER_LIVE_SETTLEMENT: "mainnet" }, "LIVE_MODE_NOT_AUTHORIZED"],
      [{ ...ok, PROVIDER_LIVE_ACK: undefined }, "LIVE_MODE_NOT_AUTHORIZED"],
      [{ ...ok, PROVIDER_LIVE_ACK: "x" }, "LIVE_MODE_NOT_AUTHORIZED"],
      [{ ...ok, FACILITATOR_URL: "http://facilitator.example" }, "FACILITATOR_URL_INVALID"],
      [{ ...ok, ALGOD_URL: "https://127.0.0.1:4001" }, "ALGOD_URL_INVALID"],
      [{ ...ok, INDEXER_URL: "https://u:p@indexer.example" }, "INDEXER_URL_INVALID"],
      [{ ...ok, INDEXER_URL: "https://indexer.example/?x=1" }, "INDEXER_URL_INVALID"],
      [{ ...ok, INDEXER_URL: undefined }, "INDEXER_URL_REQUIRED"],
    ];
    for (const [env, want] of cases) assert.equal(refused(env), want, JSON.stringify(env));
    // unset → the unchanged mock rules (loopback only)
    assert.equal(refused(net), "FACILITATOR_URL_NOT_LOOPBACK");
    assert.deepEqual(providerSettlementEndpoints(ok as NodeJS.ProcessEnv), {
      mode: "testnet",
      facilitatorUrl: "https://facilitator.example",
      algodUrl: ALGOD,
      indexerUrl: INDEXER,
      liveAck: GATE_E1_ACK,
    });
  });

  test("createProviderInstance: testnet only with the ack (second, independent check); mainnet never", () => {
    const mk = (settlementMode: any, liveAck?: string) => () =>
      createProviderInstance(
        {
          payTo: "X",
          dbPath: join(privateTempDir("payg-014a-"), "x.sqlite"),
          introspectSecret: "x".repeat(32),
          timing: { settleSafetySec: 15, renewSafetySec: 45, quoteSec: 60 },
          resources: [],
        },
        {
          facilitator: new MockFacilitator(),
          chain: new MockChain(),
          clock: new FakeClock().now,
          log: captureLogger(),
          settlementMode,
          liveAck,
        },
      );
    const notAuthorized = (e: unknown) => e instanceof SettlementConfigError && e.code === "LIVE_MODE_NOT_AUTHORIZED";
    assert.throws(mk("testnet"), notAuthorized);
    assert.throws(mk("testnet", "wrong"), notAuthorized);
    assert.throws(mk("mainnet", GATE_E1_ACK), notAuthorized);
    const inst = mk("testnet", GATE_E1_ACK)();
    assert.equal(inst.service.settlementMode, "testnet");
    inst.db.close();
  });
});

// ------------------------------------------------------------------ stubbed TestNet E2E
/** algod + indexer stand-in on an injected fetch (no socket). `onChain` holds the confirmed txIds. */
function chainStub(nowSec: () => number, opts: { genesis?: string } = {}) {
  const genesis = opts.genesis ?? GENESIS;
  const ROUND = 70_301_000;
  const onChain = new Map<string, number>();
  const calls: string[] = [];
  const res = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url: string) => {
    const u = new URL(url);
    calls.push(`${u.host}${u.pathname}`);
    if (u.origin === ALGOD) {
      if (u.pathname === "/versions") return res({ genesis_hash_b64: genesis, genesis_id: "testnet-v1.0" });
      if (u.pathname === "/v2/transactions/params")
        return res({ "genesis-hash": genesis, "genesis-id": "testnet-v1.0", "last-round": ROUND, "min-fee": 1000, fee: 0 });
      if (u.pathname === `/v2/blocks/${ROUND}`) return res({ block: { gh: genesis, gen: "testnet-v1.0", rnd: ROUND, ts: nowSec() - 2 } });
    }
    if (u.origin === INDEXER) {
      const current = ROUND + 50;
      if (u.pathname === "/health") return res({ round: current, "is-migrating": false, "db-available": true });
      if (u.pathname === `/v2/blocks/${current}`) return res({ "genesis-hash": genesis, round: current });
      if (u.pathname === "/v2/transactions") {
        const txid = u.searchParams.get("txid") ?? "";
        const r = onChain.get(txid);
        return res({ "current-round": current, transactions: r ? [{ id: txid, "confirmed-round": r }] : [] });
      }
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, onChain, calls, ROUND };
}

async function listen(app: { fetch: (r: Request) => Response | Promise<Response> }) {
  const server = await new Promise<Server>((r) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => r(s as unknown as Server)) as unknown as Server;
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe("Task 014A: stubbed TestNet slice (real keystore, real provider, no network)", () => {
  const cleanup: (() => Promise<void> | void)[] = [];
  after(async () => {
    for (const c of cleanup.reverse()) await c();
  });

  async function world() {
    const clock = new FakeClock();
    clock.t = Math.floor(Date.now() / 1000);
    const h = makeHarness({ clock, settlementMode: "testnet" });
    const provider = await listen(h.app);
    const device = await listen(
      createDeviceApp({ rentalServerUrl: provider.url, introspectSecret: INTROSPECT_SECRET, devices: DEFAULT_DEVICES }),
    );
    cleanup.push(provider.close, device.close);
    // A real encrypted keystore with a fresh random seed. Never funded; nothing is ever broadcast.
    const dir = privateTempDir("payg-014a-ks-");
    const seed = randomBytes(32);
    const address = addressOfSeed(seed);
    const ks = await encryptSeed(Buffer.from(seed), Buffer.from(PASS), { N: 2 ** 15 });
    const keystorePath = join(dir, "testnet.keystore.json");
    writeFileSync(keystorePath, JSON.stringify(ks), { mode: 0o600 });
    seed.fill(0);
    const home = tempHome();
    mkdirSync(home, { mode: 0o700 });
    const cfg: McpConfig = {
      providerUrl: provider.url,
      home,
      capability: "reserve",
      payer: address,
      paymentMode: "live",
      deviceUrl: device.url,
      timeoutMs: 5000,
      recoverOnStart: true,
      live: { algodUrl: ALGOD, indexerUrl: INDEXER, keystorePath, payerAddress: address, unlock: { kind: "fd", fd: 3 } },
    };
    const chain = chainStub(clock.now);
    // The provider's chain confirmation also puts the tx "on the indexer" the MCP reader queries.
    const prior = h.facilitator.onSuccess;
    h.facilitator.onSuccess = (p, txId) => {
      prior?.(p, txId);
      chain.onChain.set(txId, chain.ROUND + 3);
    };
    return { h, clock, provider, device, cfg, chain, address, keystorePath, home };
  }

  /** One MCP "process": its own unlocked key, live runtime and in-memory MCP client. */
  async function mcpProcess(w: Awaited<ReturnType<typeof world>>, providerFetchImpl?: typeof fetch) {
    const redactor = new Redactor();
    const lines: string[] = [];
    const log = stderrLogger(redactor, (l) => lines.push(l));
    const key = await unlockKeystore(w.keystorePath, Buffer.from(PASS));
    const store = new SecretsStore(w.home, w.cfg.providerUrl, { onLoad: RentalAgent.registerAll(redactor) });
    const rt = createLivePaymentRuntime(w.cfg, store, log, redactor, key, {
      fetchImpl: w.chain.fetchImpl,
      providerFetchImpl,
      nowSec: w.clock.now,
    });
    const agent = new RentalAgent(new ProviderClient(w.cfg.providerUrl, 5000), store, { ...w.cfg, payer: rt.payer }, log, redactor);
    await agent.open();
    const reader = new RentalReader({
      provider: new ProviderClient(w.cfg.providerUrl, 5000),
      store,
      journal: rt.journal,
      policy: { load: async () => null },
      mode: "live",
      capability: "reserve",
      log,
      chainEvidence: rt.chainEvidence,
    });
    const server = createMcpServer(agent, { capability: "reserve", mode: "live", log, redactor, lifecycle: rt.lifecycle, reader });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "agent-014a", version: "0.0.0" });
    await client.connect(ct);
    const m: McpProc = { client, stderr: () => lines.join(""), close: () => client.close() };
    cleanup.push(
      () => client.close(),
      () => key.lock(),
    );
    return { rt, key, agent, tool: (name: string, args: Record<string, unknown> = {}) => call(m, name, args), logs: () => lines.join("") };
  }

  const writePolicy = (w: Awaited<ReturnType<typeof world>>) =>
    writeFileSync(
      join(w.home, "policy.json"),
      JSON.stringify({
        version: 1,
        maxPerTx: "50000",
        maxPerSession: "200000",
        maxPerDay: "200000",
        allowedProviders: [w.cfg.providerUrl],
        allowedRecipients: [w.h.provider],
        allowedAssets: [{ network: ALGORAND_TESTNET, asaId: USDC_TESTNET_ASA }],
        allowedNetworks: [ALGORAND_TESTNET],
      }),
      { mode: 0o600 },
    );
  const cheapest = async (P: Awaited<ReturnType<typeof mcpProcess>>) => {
    const list = await P.tool("list_resources", { availableOnly: true });
    assert.equal(list.env.ok, true, list.text);
    assert.equal(list.env.mode, "TESTNET");
    for (const r of list.env.data as any[])
      for (const t of r.pricing)
        if (BigInt(t.amount) <= 50_000n && r.operations.length)
          return { resourceId: r.resourceId, durationSec: t.durationSec, op: r.operations[0] };
    throw new Error("no resource within the 0.05 USDC per-tx cap");
  };

  test("reserve → keystore-signed TestNet payment → chain-confirmed ACTIVE → testnet label → operate → release", async () => {
    const w = await world();
    writePolicy(w);
    const P = await mcpProcess(w);
    const pick = await cheapest(P);
    const r = await P.tool("reserve_resource", {
      requestId: "req-014a-000001",
      resourceId: pick.resourceId,
      durationSec: pick.durationSec,
    });
    assert.equal(r.env.ok, true, r.text);
    const rentalId = r.env.data.rentalId as string;
    const a = await P.tool("activate_rental", { rentalId });
    assert.equal(a.env.ok, true, a.text);
    assert.equal(a.env.mode, "TESTNET");
    assert.equal(a.env.data.state, "ACTIVE");
    assert.equal(a.env.data.paymentId, activationPaymentId(rentalId));
    const txId = a.env.data.txId as string;
    assert.deepEqual(w.h.facilitator.settleCalls, [txId]);
    assert.ok(w.h.chain.calls.includes(txId), "the provider confirmed from the chain, not from the facilitator answer");

    // Journal: signed by the keystore, TestNet, x402 fee-payer group, signed bytes never in any output.
    const j = await P.rt.journal.read();
    assert.equal(j.payments.length, 1);
    const rec = j.payments[0];
    assert.equal(rec.signature?.signerId, `keystore:${w.address}`);
    assert.equal(rec.intent.network, ALGORAND_TESTNET);
    assert.equal(rec.signature?.paymentGroupB64.length, 2, "[fee payer (unsigned), payer axfer (signed)]");
    assert.equal(rec.state, "confirmed");
    assert.ok(!a.text.includes(rec.signature!.signedTxnB64));

    // Read model: provider chain evidence with an explorer link + the independent indexer check → "testnet".
    const ev = await P.tool("get_payment_evidence", { rentalId });
    assert.equal(ev.env.ok, true, ev.text);
    assert.equal(ev.env.data.customer[0].settlement, "testnet");
    const pp = ev.env.data.provider.payments[0];
    assert.equal(pp.evidenceSource, "chain");
    assert.equal(typeof pp.confirmedRound, "number");
    assert.equal(pp.explorerUrl, `https://lora.algokit.io/testnet/transaction/${txId}`);
    assert.match(ev.env.data.note, /^TESTNET:/);
    assert.ok(w.chain.calls.includes("indexer.testnet.example/v2/transactions"));

    // Operate + release on the same rental.
    const o = await P.tool("operate_device", { rentalId, operation: pick.op });
    assert.equal(o.env.ok, true, o.text);
    const rel = await P.tool("release_rental", { rentalId });
    assert.equal(rel.env.ok, true, rel.text);
    const g = await P.tool("get_rental", { rentalId });
    assert.equal(g.env.data.state, "ENDED");
    // Every network call of the MCP side went to the two configured hosts only.
    assert.ok(w.chain.calls.every((c) => c.startsWith("algod.testnet.example/") || c.startsWith("indexer.testnet.example/")));
  });

  test("no owner policy → denied before anything is signed (live mode keeps the policy gate)", async () => {
    const w = await world();
    const P = await mcpProcess(w);
    const pick = await cheapest(P);
    const r = await P.tool("reserve_resource", {
      requestId: "req-014a-000005",
      resourceId: pick.resourceId,
      durationSec: pick.durationSec,
    });
    const denied = await P.tool("activate_rental", { rentalId: r.env.data.rentalId });
    assert.equal(denied.env.ok, false);
    assert.match(denied.text, /POLICY_MISSING/);
    assert.ok((await P.rt.journal.read()).payments.every((p) => p.signature === null));
    assert.equal(w.h.facilitator.settleCalls.length, 0);
  });

  test("not on the indexer → never labelled testnet (fail closed), even though the provider confirmed", async () => {
    const w = await world();
    w.h.facilitator.onSuccess = ((orig) => (p: any, txId: string) => {
      orig?.(p, txId);
      w.chain.onChain.delete(txId);
    })(w.h.facilitator.onSuccess);
    writePolicy(w);
    const P = await mcpProcess(w);
    const pick = await cheapest(P);
    const r = await P.tool("reserve_resource", {
      requestId: "req-014a-000002",
      resourceId: pick.resourceId,
      durationSec: pick.durationSec,
    });
    const a = await P.tool("activate_rental", { rentalId: r.env.data.rentalId });
    assert.equal(a.env.data.state, "ACTIVE", a.text);
    const ev = await P.tool("get_payment_evidence", { rentalId: r.env.data.rentalId });
    assert.equal(ev.env.data.customer[0].settlement, "testnet_pending");
  });

  test("lost activation response → new process → recovered by txId with the SAME bytes; exactly one signature; never re-signed", async () => {
    const w = await world();
    writePolicy(w);
    // Process 1: the provider commits the activation, then the response is lost.
    const lossy: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      const paid = new Headers(init?.headers).has("PAYMENT-SIGNATURE");
      if (/\/rentals\/[^/]+\/activate$/.test(String(input)) && init?.method === "POST" && paid) {
        await res.arrayBuffer();
        throw new TypeError("fetch failed (connection reset after the request was processed)");
      }
      return res;
    };
    const P1 = await mcpProcess(w, lossy);
    const pick = await cheapest(P1);
    const r = await P1.tool("reserve_resource", {
      requestId: "req-014a-000003",
      resourceId: pick.resourceId,
      durationSec: pick.durationSec,
    });
    const rentalId = r.env.data.rentalId as string;
    const a1 = await P1.tool("activate_rental", { rentalId });
    assert.equal(a1.env.ok, false, a1.text);
    const before = (await P1.rt.journal.read()).payments[0];
    assert.ok(before.signature, "signed bytes are journaled before submission");
    assert.notEqual(before.state, "confirmed");
    assert.equal(w.h.facilitator.settleCalls.length, 1, "the provider settled once");
    P1.key.lock(); // "process exit"

    // Process 2: recovery at startup (as main.ts does), then the tool call.
    const P2 = await mcpProcess(w);
    await P2.agent.recoverPending();
    const recovered = await P2.rt.coordinator.recoverAll();
    assert.deepEqual(
      recovered.map((x) => [x.paymentId, x.state, x.txId]),
      [[activationPaymentId(rentalId), "confirmed", before.signature!.txId]],
    );
    const after2 = (await P2.rt.journal.read()).payments;
    assert.equal(after2.length, 1);
    assert.equal(after2[0].signature?.signedTxnB64, before.signature!.signedTxnB64, "the same signed bytes; nothing re-signed");
    assert.equal(w.h.facilitator.settleCalls.length, 1, "never settled twice");
    const a2 = await P2.tool("activate_rental", { rentalId });
    assert.equal(a2.env.ok, true, a2.text);
    assert.equal(a2.env.data.state, "ACTIVE");
    assert.equal(a2.env.data.txId, before.signature!.txId);
  });

  test("MainNet node → the live runtime refuses to build a payment (no signature)", async () => {
    const w = await world();
    writePolicy(w);
    w.chain.fetchImpl = chainStub(w.clock.now, { genesis: MAINNET_GENESIS }).fetchImpl;
    const P = await mcpProcess(w);
    const pick = await cheapest(P);
    const r = await P.tool("reserve_resource", {
      requestId: "req-014a-000004",
      resourceId: pick.resourceId,
      durationSec: pick.durationSec,
    });
    const a = await P.tool("activate_rental", { rentalId: r.env.data.rentalId });
    assert.equal(a.env.ok, false, a.text);
    const j = await P.rt.journal.read();
    assert.ok(
      j.payments.every((p) => p.signature === null),
      "nothing signed against a MainNet view",
    );
    assert.equal(w.h.facilitator.settleCalls.length, 0);
    await assert.rejects(P.rt.chainParams.verifyNetwork(), /MainNet/);
  });

  test("the runtime refuses a key that is not the declared payer, a locked key, and mock mode", async () => {
    const w = await world();
    const redactor = new Redactor();
    const log = stderrLogger(redactor, () => {});
    const store = new SecretsStore(w.home, w.cfg.providerUrl, { onLoad: RentalAgent.registerAll(redactor) });
    const key = await unlockKeystore(w.keystorePath, Buffer.from(PASS));
    const other = { ...w.cfg, live: { ...w.cfg.live!, payerAddress: addressOfSeed(Buffer.alloc(32, 9)) } };
    assert.throws(() => createLivePaymentRuntime(other, store, log, redactor, key), /PAYG_PAYER_ADDRESS/);
    assert.throws(() => createLivePaymentRuntime({ ...w.cfg, paymentMode: "mock" }, store, log, redactor, key), /PAYG_PAYMENT_MODE=live/);
    key.lock();
    assert.throws(() => createLivePaymentRuntime(w.cfg, store, log, redactor, key), /locked/);
  });
});
