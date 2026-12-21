// Test harness: real SQLite file, mock facilitator, mock chain, local mock algod (suggested
// params only) so the stock @x402 client builds real signed transactions offline.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { ALGORAND_TESTNET, type Resource, USDC_TESTNET_ASA } from "@payg/rental-domain";
import { ALGORAND_TESTNET_GENESIS_HASH, decodeSignedTransaction, getTransactionId, toClientAvmSigner } from "@x402/avm";
import { ExactAvmScheme } from "@x402/avm/exact/client";
import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse } from "@x402/core/types";
import { Hono } from "hono";
import { createApp } from "../src/app.ts";
import { defaultCatalog } from "../src/catalog.ts";
import type { ChainClient, TxLookup } from "../src/chain.ts";
import { type Db, openDb } from "../src/db.ts";
import { PaymentGateway } from "../src/payments.ts";
import { Reconciler } from "../src/reconciler.ts";
import { RentalService, type SettlementMode } from "../src/service.ts";
import { type Logger, redact } from "../src/util.ts";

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

export const FEE_PAYER = "ZMFK2OI7ZBD2U27ISERZC4S6LKM6WMFJPZQ4MYNJDZ2VNBNMBA67RA22AA";
export const INTROSPECT_SECRET = "test-introspect-secret-0123456789";

export function newKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const d = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url");
  const x = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
  const keyB64 = Buffer.concat([d, x]).toString("base64");
  return { keyB64, address: toClientAvmSigner(keyB64).address };
}

export class FakeClock {
  t = 1_800_000_000;
  now = () => this.t;
  advance(s: number) {
    this.t += s;
  }
}

export function txIdOfPayload(p: PaymentPayload) {
  const inner = p.payload as { paymentGroup: string[]; paymentIndex: number };
  return getTransactionId(new Uint8Array(Buffer.from(inner.paymentGroup[inner.paymentIndex], "base64")));
}

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
export function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

/** Controllable facilitator. Records every verify/settle call. */
export class MockFacilitator implements FacilitatorClient {
  verifyCalls: string[] = [];
  settleCalls: string[] = [];
  verifyImpl: (p: PaymentPayload) => Promise<VerifyResponse> = async () => ({ isValid: true });
  settleImpl: (p: PaymentPayload, txId: string) => Promise<SettleResponse> = async (_p, txId) => ({
    success: true,
    transaction: txId,
    network: ALGORAND_TESTNET,
  });
  async getSupported() {
    return {
      kinds: [{ x402Version: 2, scheme: "exact", network: ALGORAND_TESTNET, extra: { feePayer: FEE_PAYER } }],
      extensions: [],
      signers: {},
    } as any;
  }
  async verify(p: PaymentPayload, _r: PaymentRequirements) {
    this.verifyCalls.push(txIdOfPayload(p));
    return this.verifyImpl(p);
  }
  /** Called after a successful settle (the harness uses it to put the tx "on chain"). */
  onSuccess?: (p: PaymentPayload, txId: string) => void;
  async settle(p: PaymentPayload, _r: PaymentRequirements) {
    const txId = txIdOfPayload(p);
    this.settleCalls.push(txId);
    const res = await this.settleImpl(p, txId);
    if (res.success) this.onSuccess?.(p, txId);
    return res;
  }
}

/** Chain facts of the payment transaction inside a payload. */
export function axferOf(p: PaymentPayload) {
  const inner = p.payload as { paymentGroup: string[]; paymentIndex: number };
  const t = decodeSignedTransaction(inner.paymentGroup[inner.paymentIndex]).txn;
  return {
    sender: t.sender.toString(),
    receiver: t.assetTransfer!.receiver.toString(),
    assetId: t.assetTransfer!.assetId.toString(),
    amount: t.assetTransfer!.amount,
    lastValid: Number(t.lastValid),
  };
}

export class MockChain implements ChainClient {
  /** When true, a facilitator-successful payment appears on chain at the clock time of settlement. */
  autoConfirm = true;
  round = 1000;
  results = new Map<string, TxLookup>();
  calls: string[] = [];
  fallback: TxLookup = { status: "error", reason: "no fixture" };
  async lookup(txId: string) {
    this.calls.push(txId);
    return this.results.get(txId) ?? this.fallback;
  }
}

/** Local algod stand-in that only serves suggested params (TestNet genesis). */
export async function startMockAlgod(
  genesisHash = ALGORAND_TESTNET_GENESIS_HASH,
): Promise<{ url: string; close: () => void; paths: string[] }> {
  const paths: string[] = [];
  const app = new Hono();
  app.all("*", (c) => {
    paths.push(c.req.path);
    if (c.req.path === "/v2/transactions/params") {
      return c.json({
        "consensus-version": "https://github.com/algorandfoundation/specs/tree/main",
        fee: 0,
        "genesis-hash": genesisHash,
        "genesis-id": "testnet-v1.0",
        "last-round": 1000,
        "min-fee": 1000,
      });
    }
    return c.json({ message: "not mocked" }, 404);
  });
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise<void>((r) => server.once("listening", () => r()));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => server.close(), paths };
}

export function captureLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const push = (level: string) => (e: string, f?: Record<string, unknown>) => lines.push(JSON.stringify({ level, e, ...redact(f) }));
  return { lines, info: push("info"), warn: push("warn") };
}

export interface Harness {
  dbPath: string;
  db: Db;
  clock: FakeClock;
  facilitator: MockFacilitator;
  chain: MockChain;
  service: RentalService;
  reconciler: Reconciler;
  app: ReturnType<typeof createApp>;
  log: ReturnType<typeof captureLogger>;
  provider: string;
  request: (path: string, init?: RequestInit) => Promise<Response>;
}

export function makeHarness(
  opts: {
    dbPath?: string;
    clock?: FakeClock;
    facilitator?: MockFacilitator;
    provider?: string;
    catalog?: (payTo: string) => Resource[];
    /** Task 011.0: mock by default (the harness settles against mocks). "testnet" exercises the
     * reserved chain-evidence vocabulary of RentalService; wiring (createProviderInstance) refuses it. */
    settlementMode?: SettlementMode;
  } = {},
): Harness {
  const dbPath = opts.dbPath ?? join(privateTempDir("payg-"), "rental.sqlite");
  const db = openDb(dbPath);
  const clock = opts.clock ?? new FakeClock();
  const facilitator = opts.facilitator ?? new MockFacilitator();
  const chain = new MockChain();
  facilitator.onSuccess = (p, txId) => {
    if (!chain.autoConfirm || chain.results.has(txId)) return;
    const a = axferOf(p);
    chain.results.set(txId, {
      status: "found",
      tx: {
        txId,
        confirmedRound: ++chain.round,
        roundTime: clock.t,
        sender: a.sender,
        receiver: a.receiver,
        assetId: a.assetId,
        amount: a.amount,
      },
    });
  };
  const provider = opts.provider ?? newKey().address;
  const log = captureLogger();
  const gateway = new PaymentGateway(facilitator, {
    network: ALGORAND_TESTNET,
    asaId: USDC_TESTNET_ASA,
    payTo: provider,
    maxTimeoutSeconds: 60,
  });
  const service = new RentalService(
    db,
    gateway,
    (opts.catalog ?? defaultCatalog)(provider),
    {
      settleSafetySec: 15,
      renewSafetySec: 45,
      quoteSec: 60,
      settlementMode: opts.settlementMode ?? "mock",
      explorerTxUrl: (t) => `https://lora.algokit.io/testnet/transaction/${t}`,
      chainConfirm: { attempts: 2, delayMs: 0 },
    },
    clock.now,
    log,
    chain,
  );
  const reconciler = new Reconciler(db, service, chain, clock.now, log, 30);
  const app = createApp({ service, introspectSecret: INTROSPECT_SECRET, log });
  const request = async (path: string, init?: RequestInit) => app.request(`http://provider.test${path}`, init);
  return { dbPath, db, clock, facilitator, chain, service, reconciler, app, log, provider, request };
}

export const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

let keyCounter = 0;
/** Client-side renterKey: 32 CSPRNG bytes, base64url (what the agent MCP will generate). */
export const newRenterKey = () => randomBytes(32).toString("base64url");

export async function reserve(h: Harness, payer: string, agentRef = "agent-a", renterKey = newRenterKey()) {
  const res = await h.request(
    "/rentals",
    json(
      { resourceId: "dev-scope-01", durationSec: 300, payer, idempotencyKey: `k${++keyCounter}` },
      { "X-Agent-Ref": agentRef, "X-Renter-Key": renterKey },
    ),
  );
  const body = (await res.json()) as any;
  // The server never returns the key; the client already holds it.
  return { res, body: res.status === 201 || res.status === 200 ? { ...body, renterKey } : body, serverBody: body };
}

/**
 * Sign a payment for a 402 response using the stock x402 client. `tamper` may alter the
 * requirements the client signs for; `accepted` is then restored to the server's
 * requirements so only the provider's own transaction checks can catch the difference.
 */
export async function signFor(
  res402: Response,
  keyB64: string,
  algodUrl: string,
  tamper?: (r: PaymentRequirements) => PaymentRequirements,
): Promise<{ header: string; payload: PaymentPayload; txId: string }> {
  const pr = decodePaymentRequiredHeader(res402.headers.get("PAYMENT-REQUIRED") as string);
  const original = pr.accepts[0];
  const signed = tamper ? tamper(structuredClone(original)) : original;
  // Spend controls off only so tests can sign deliberately wrong requirements; the provider must catch them.
  const client = x402Client.fromConfig({
    schemes: [{ network: "algorand:*", client: new ExactAvmScheme(toClientAvmSigner(keyB64), { algodUrl }) }],
    spendControls: false,
  });
  const payload = await client.createPaymentPayload({ ...pr, accepts: [signed] });
  payload.accepted = original;
  return { header: encodePaymentSignatureHeader(payload), payload, txId: txIdOfPayload(payload) };
}

/** Reserve + pay + activate. Returns ids, secrets and the activation txid. */
export async function activeRental(h: Harness, algodUrl: string, who = newKey()) {
  const { body } = await reserve(h, who.address);
  const k = { "X-Renter-Key": body.renterKey as string };
  const r402 = await h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: k });
  const s = await signFor(r402, who.keyB64, algodUrl);
  const res = await h.request(`/rentals/${body.rentalId}/activate`, { method: "POST", headers: { ...k, "PAYMENT-SIGNATURE": s.header } });
  const out = (await res.json()) as any;
  if (res.status !== 200) throw new Error(`activation failed ${res.status} ${JSON.stringify(out)}`);
  return {
    rentalId: body.rentalId as string,
    renterKey: body.renterKey as string,
    key: k,
    accessToken: out.accessToken as string,
    txId: s.txId,
    header: s.header,
    who,
    body: out,
  };
}

/** Quote a renewal and return the 402 response for paying it. */
export async function quoteRenewal(h: Harness, rentalId: string, key: Record<string, string>, idem = `rn${Math.random()}`) {
  const q = await h.request(`/rentals/${rentalId}/renewals`, json({ durationSec: 300, idempotencyKey: idem }, key));
  const quote = (await q.json()) as any;
  const r402 = await h.request(`/renewals/${quote.renewalId}/pay`, { method: "POST", headers: key });
  return { status: q.status, quote, r402 };
}
