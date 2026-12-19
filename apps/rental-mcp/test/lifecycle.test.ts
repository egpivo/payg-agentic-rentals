// Task 005.6 / Gate A3: end-to-end MCP rental lifecycle (mock payments only).
// Real rental-server (SQLite, mock facilitator + chain) and real device-sim on loopback ports; the
// MCP server runs in-process over the SDK's in-memory transport so each agent can use its own
// ephemeral MockSigningBackend. No network beyond 127.0.0.1, no wallet, no transactions, no sleeps.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, test } from "node:test";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ALGORAND_TESTNET, USDC_TESTNET_ASA } from "@payg/rental-domain";
import { createDeviceApp, DEFAULT_DEVICES } from "../../device-sim/src/app.ts";
import { INTROSPECT_SECRET } from "../../rental-server/test/helpers.ts";
import { activationPaymentId, RentalLifecycle } from "../src/lifecycle.ts";
import { Redactor, stderrLogger } from "../src/log.ts";
import {
  type ChainParamsSource,
  GuardedSigner,
  MockSigningBackend,
  PaymentAuthority,
  PaymentCoordinator,
  PaymentJournal,
  registerJournalSecrets,
  StaticPolicySource,
  testAddressOf,
  X402ProviderSubmitter,
} from "../src/payments/index.ts";
import { ProviderClient } from "../src/provider-client.ts";
import { RentalAgent } from "../src/reservations.ts";
import { SecretsStore } from "../src/secrets-store.ts";
import { createMcpServer } from "../src/server.ts";
import { call, type McpProc, type Provider, startProvider, tempHome } from "./helpers.ts";

const TESTNET_GENESIS_B64 = "SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=";

async function startDevice(providerUrl: string) {
  const app = createDeviceApp({ rentalServerUrl: providerUrl, introspectSecret: INTROSPECT_SECRET, devices: DEFAULT_DEVICES });
  const server = await new Promise<Server>((res) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => res(s as unknown as Server)) as unknown as Server;
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** One agent: its own secrets home, journal, ephemeral key and in-process MCP server. */
async function startAgent(name: string, p: Provider, deviceUrl: string) {
  const home = tempHome();
  const seed = randomBytes(32);
  const payer = testAddressOf(seed);
  const redactor = new Redactor();
  const lines: string[] = [];
  const log = stderrLogger(redactor, (l) => lines.push(l));
  const store = new SecretsStore(home, p.url, { onLoad: RentalAgent.registerAll(redactor) });
  const journal = new PaymentJournal(home, p.url, { onLoad: registerJournalSecrets(redactor) });
  const nowSec = p.h.clock.now;
  const chain: ChainParamsSource = {
    view: async () => ({
      genesisHashB64: TESTNET_GENESIS_B64,
      genesisId: "testnet-v1.0",
      anchor: { round: 70_301_000n, timeSec: nowSec() - 2 },
      minFee: 1000n,
      feePerByte: 0n,
    }),
  };
  const policy = new StaticPolicySource({
    version: 1,
    maxPerTx: "100000",
    maxPerSession: "1000000",
    maxPerDay: "1000000",
    allowedProviders: [p.url],
    allowedRecipients: [p.h.provider],
    allowedAssets: [{ network: ALGORAND_TESTNET, asaId: USDC_TESTNET_ASA }],
    allowedNetworks: [ALGORAND_TESTNET],
  });
  const backend = new MockSigningBackend(seed);
  const authority = new PaymentAuthority();
  const lifecycle = new RentalLifecycle({
    store,
    providerUrl: p.url,
    deviceUrl,
    journal,
    network: ALGORAND_TESTNET,
    nowSec,
    log,
    redactor,
  });
  const coordinator = new PaymentCoordinator({
    journal,
    policy,
    authority,
    signer: new GuardedSigner(backend, policy, authority.verifier(), nowSec),
    submitter: new X402ProviderSubmitter(journal, lifecycle.transport()),
    binding: { providerUrl: p.url, network: ALGORAND_TESTNET, payer },
    sessionId: `session-${name}`,
    nowSec,
    log,
    redactor,
    chain,
  });
  lifecycle.useCoordinator(coordinator);
  const agent = new RentalAgent(new ProviderClient(p.url, 5000), store, { capability: "reserve", payer }, log, redactor);
  const server = createMcpServer(agent, { capability: "reserve", log, redactor, lifecycle });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: `agent-${name}`, version: "0.0.0" });
  await client.connect(ct);
  const texts: string[] = [];
  const m: McpProc = { client, stderr: () => lines.join(""), close: () => client.close() };
  const tool = async (tool: string, args: Record<string, unknown> = {}) => {
    const r = await call(m, tool, args);
    texts.push(r.text);
    return r;
  };
  /** Every secret this agent holds: renterKeys, access tokens, signed bytes, the key seed. */
  const secrets = async () => {
    const s = await store.read();
    const j = await journal.read();
    return [
      seed.toString("hex"),
      seed.toString("base64"),
      ...s.reservations.map((r) => r.renterKey),
      ...s.reservations.flatMap((r) => (r.activation?.accessToken ? [r.activation.accessToken] : [])),
      ...j.payments.flatMap((x) => (x.signature ? [x.signature.signedTxnB64] : [])),
    ];
  };
  return { home, payer, backend, store, journal, tool, texts, secrets, close: () => client.close() };
}

type Agent = Awaited<ReturnType<typeof startAgent>>;
const tokenOf = async (a: Agent, rentalId: string) =>
  (await a.store.read()).reservations.find((r) => r.result?.rentalId === rentalId)?.activation?.accessToken;

describe("MCP rental lifecycle (Gate A3, mock payments)", () => {
  const cleanup: (() => Promise<void>)[] = [];
  after(async () => {
    for (const c of cleanup.reverse()) await c();
  });
  const usedTokens: string[] = [];
  const allTexts: string[] = [];
  const allSecrets: string[] = [];

  test("A: discover → reserve → pay+activate → operate; B: occupied, no payment; A release; B rents; duplicates; expiry", async () => {
    const p = await startProvider();
    const dev = await startDevice(p.url);
    cleanup.push(p.close, dev.close);
    const A = await startAgent("A", p, dev.url);
    const B = await startAgent("B", p, dev.url);
    cleanup.push(A.close, B.close);

    // 1. discover
    const list = await A.tool("list_resources", { availableOnly: true });
    assert.equal(list.env.ok, true);
    const res = list.env.data.find((r: any) => r.resourceId === "dev-scope-01");
    assert.ok(res, "resource discovered");

    // 2. reserve
    const r1 = await A.tool("reserve_resource", { requestId: "req-A-0000001", resourceId: "dev-scope-01", durationSec: 300 });
    assert.equal(r1.env.ok, true, r1.text);
    const rentalA = r1.env.data.rentalId as string;
    assert.equal(r1.env.data.state, "HELD");

    // 3. authorize payment + activate
    const a1 = await A.tool("activate_rental", { rentalId: rentalA });
    assert.equal(a1.env.ok, true, a1.text);
    assert.deepEqual([a1.env.data.state, a1.env.data.accessToken, a1.env.data.replayed], ["ACTIVE", "stored_locally", false]);
    assert.equal(a1.env.data.paymentId, activationPaymentId(rentalA));
    assert.equal(A.backend.calls.length, 1);
    assert.equal(p.h.facilitator.settleCalls.length, 1);
    assert.equal(p.h.facilitator.settleCalls[0], a1.env.data.txId);
    const tokA = await tokenOf(A, rentalA);
    assert.ok(tokA, "access token stored locally");
    usedTokens.push(tokA as string);

    // 4. operate
    const o1 = await A.tool("operate_device", { rentalId: rentalA, operation: "measure" });
    assert.equal(o1.env.ok, true, o1.text);
    assert.equal(o1.env.data.sequence, 1);
    assert.equal(typeof o1.env.data.result.vpp, "number");

    // 5. B cannot reserve the occupied resource and initiates NO payment
    const b1 = await B.tool("reserve_resource", { requestId: "req-B-0000001", resourceId: "dev-scope-01", durationSec: 300 });
    assert.equal(b1.env.ok, false);
    assert.equal(b1.env.code, "OCCUPIED");
    const bTry = await B.tool("activate_rental", { rentalId: rentalA }); // B holds no credential for A's rental
    assert.equal(bTry.env.code, "NO_CREDENTIAL");
    assert.equal(B.backend.calls.length, 0, "B signer untouched");
    assert.equal((await B.journal.read()).payments.length, 0, "B journal untouched");
    assert.equal(p.h.facilitator.settleCalls.length, 1);

    // 8a. duplicate activate: no new payment
    const a2 = await A.tool("activate_rental", { rentalId: rentalA });
    assert.equal(a2.env.ok, true);
    assert.deepEqual([a2.env.data.replayed, a2.env.data.txId], [true, a1.env.data.txId]);
    assert.equal(A.backend.calls.length, 1);
    assert.equal(p.h.facilitator.settleCalls.length + p.h.facilitator.verifyCalls.length, 2);
    assert.equal((await A.journal.read()).payments.length, 1);

    // 6. release (and 8b. duplicate release)
    const rel = await A.tool("release_rental", { rentalId: rentalA });
    assert.equal(rel.env.ok, true, rel.text);
    assert.deepEqual([rel.env.data.state, rel.env.data.endReason, rel.env.data.replayed], ["ENDED", "released", false]);
    const rel2 = await A.tool("release_rental", { rentalId: rentalA });
    assert.deepEqual([rel2.env.ok, rel2.env.data.replayed, rel2.env.data.endedAt], [true, true, rel.env.data.endedAt]);
    assert.equal(A.backend.calls.length, 1);
    assert.equal((await A.journal.read()).payments.length, 1);

    // 10a. released rental cannot operate: refused locally (token dropped) AND by the device
    const o2 = await A.tool("operate_device", { rentalId: rentalA, operation: "measure" });
    assert.deepEqual([o2.env.ok, o2.env.code], [false, "RENTAL_NOT_ACTIVE"]);
    const direct = await fetch(`${dev.url}/device/dev-scope-01/operations`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokA}`, "content-type": "application/json" },
      body: JSON.stringify({ operation: "measure" }),
    });
    assert.equal(direct.status, 403, "revoked token refused by the device");
    const a3 = await A.tool("activate_rental", { rentalId: rentalA });
    assert.deepEqual([a3.env.ok, a3.env.code], [false, "RENTAL_ENDED"]);
    assert.equal(A.backend.calls.length, 1);

    // 7. B reserves and activates
    const b2 = await B.tool("reserve_resource", { requestId: "req-B-0000002", resourceId: "dev-scope-01", durationSec: 300 });
    assert.equal(b2.env.ok, true, b2.text);
    const rentalB = b2.env.data.rentalId as string;
    const ba = await B.tool("activate_rental", { rentalId: rentalB });
    assert.equal(ba.env.ok, true, ba.text);
    assert.equal(B.backend.calls.length, 1);
    const bo = await B.tool("operate_device", { rentalId: rentalB, operation: "self_test" });
    assert.equal(bo.env.ok, true, bo.text);
    usedTokens.push((await tokenOf(B, rentalB)) as string);

    // 10b. expired rental cannot operate (device introspects live)
    p.h.clock.advance(301);
    const bx = await B.tool("operate_device", { rentalId: rentalB, operation: "measure" });
    assert.deepEqual([bx.env.ok, bx.env.code], [false, "RENTAL_NOT_ACTIVE"]);
    assert.equal(B.backend.calls.length, 1);

    allTexts.push(...A.texts, ...B.texts);
    allSecrets.push(...(await A.secrets()), ...(await B.secrets()));
  });

  test("9: unknown payment outcome keeps the original txId and bytes across retries; never re-signs", async () => {
    const p = await startProvider();
    const dev = await startDevice(p.url);
    cleanup.push(p.close, dev.close);
    const A = await startAgent("U", p, dev.url);
    cleanup.push(A.close);
    const r = await A.tool("reserve_resource", { requestId: "req-U-0000001", resourceId: "dev-scope-01", durationSec: 300 });
    const rentalId = r.env.data.rentalId as string;

    p.h.facilitator.settleImpl = async () => {
      throw new Error("facilitator timeout");
    };
    const a1 = await A.tool("activate_rental", { rentalId });
    assert.deepEqual([a1.env.ok, a1.env.code, a1.env.retryable], [false, "PAYMENT_PENDING", true], a1.text);
    const txId = a1.env.details.txId as string;
    assert.ok(txId);
    const rec1 = (await A.journal.read()).payments[0];
    const bytes = rec1.signature?.signedTxnB64;
    assert.ok(bytes);
    assert.equal(A.backend.calls.length, 1);

    // retry while still unresolved: same txId, same bytes, no new signature, no new settle
    const a2 = await A.tool("activate_rental", { rentalId });
    assert.deepEqual([a2.env.code, a2.env.details.txId], ["PAYMENT_PENDING", txId]);
    assert.equal(A.backend.calls.length, 1);
    assert.equal(p.h.facilitator.settleCalls.length, 1);
    assert.equal((await A.journal.read()).payments[0].signature?.signedTxnB64, bytes);

    // the transaction lands on chain; the provider reconciles by txId
    const i = rec1.intent;
    p.h.chain.results.set(txId, {
      status: "found",
      tx: {
        txId,
        confirmedRound: 1001,
        roundTime: p.h.clock.t,
        sender: i.payer,
        receiver: i.recipient,
        assetId: i.asset.asaId,
        amount: BigInt(i.amount),
      },
    });
    await p.h.reconciler.runOnce();

    const a3 = await A.tool("activate_rental", { rentalId });
    assert.equal(a3.env.ok, true, a3.text);
    assert.deepEqual([a3.env.data.state, a3.env.data.txId, a3.env.data.accessToken], ["ACTIVE", txId, "stored_locally"]);
    assert.equal(A.backend.calls.length, 1, "never re-signed");
    assert.equal(p.h.facilitator.settleCalls.length, 1, "never settled twice");
    const rec3 = (await A.journal.read()).payments;
    assert.equal(rec3.length, 1);
    assert.deepEqual([rec3[0].state, rec3[0].signature?.txId, rec3[0].signature?.signedTxnB64], ["confirmed", txId, bytes]);
    const o = await A.tool("operate_device", { rentalId, operation: "measure" });
    assert.equal(o.env.ok, true, o.text);

    allTexts.push(...A.texts);
    allSecrets.push(...(await A.secrets()));
  });

  test("no secret (renterKey, access token, signed bytes, key seed) appears in any tool response", () => {
    assert.ok(allTexts.length > 15);
    assert.ok(usedTokens.length >= 2);
    for (const s of [...allSecrets, ...usedTokens]) {
      assert.ok(s && s.length >= 16);
      for (const t of allTexts) assert.ok(!t.includes(s), "secret leaked into a tool response");
    }
    for (const t of allTexts) assert.ok(!/accessToken"\s*:\s*"at_/.test(t) && !/Bearer/.test(t));
  });
});
