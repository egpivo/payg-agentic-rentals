// Task 005.7: live network adapters, verified OFFLINE. Every "network" here is a local node:http
// server on 127.0.0.1 or an injected fetch. No algod/indexer/facilitator on the internet is
// contacted, no wallet file is read, keys are ephemeral.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test } from "node:test";
import { Address } from "@algorandfoundation/algokit-utils/common";
import { decodeSignedTransaction, decodeTransaction, encodeTransactionRaw, Transaction } from "@algorandfoundation/algokit-utils/transact";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { HTTPFacilitatorClient } from "@x402/core/server";
import {
  askChain,
  ephemeralTestSeed,
  IndexerChainEvidence,
  KeystoreSigningBackend,
  MAINNET_GENESIS_HASH_B64,
  TESTNET_GENESIS_HASH_B64,
  UnlockedKey,
  X402ProviderSubmitter,
} from "../src/payments/index.ts";
import {
  AlgodChainParamsSource,
  buildUsdcOptIn,
  ChainParamsError,
  createLiveAdapters,
  type FetchLike,
  HttpFacilitatorAdapter,
  HttpIndexerSearchClient,
  HttpProviderTransport,
  OptInError,
  UsdcAccountReadiness,
  validateUsdcOptIn,
  validityWindow,
  type X402Requirements,
} from "../src/payments/live/index.ts";
import { AlgodOptInSubmitter, lockingKeystoreBackend, runUsdcOptIn } from "../src/payments/live/optin-run.ts";
import { ROOT, tempHome } from "./helpers.ts";
import { ANCHOR_ROUND, intent, makeCoordinator, NOW, PAYER, PROVIDER, RECIPIENT } from "./payment-fixtures.ts";

type Handler = (
  req: IncomingMessage,
  body: Buffer,
) => { status: number; body?: unknown; delayMs?: number } | Promise<{ status: number; body?: unknown; delayMs?: number }>;

/** Local mock server on 127.0.0.1. Records every request. */
async function mock(routes: Record<string, Handler>) {
  const seen: { method: string; url: string; headers: IncomingMessage["headers"]; body: Buffer }[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      const path = (req.url ?? "").split("?")[0];
      const h = routes[`${req.method} ${path}`] ?? routes[`${req.method} *`];
      const r = h ? await h(req, body) : { status: 404, body: { message: "no route" } };
      const send = () => {
        if (res.destroyed) return;
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(r.body === undefined ? "" : JSON.stringify(r.body));
      };
      if (r.delayMs) setTimeout(send, r.delayMs);
      else send();
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    seen,
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}

const T = { gh: TESTNET_GENESIS_HASH_B64, gen: "testnet-v1.0" };
const ROUND = Number(ANCHOR_ROUND);
function algodRoutes(
  over: Partial<{ versions: unknown; params: unknown; block: unknown; account: unknown }> = {},
): Record<string, Handler> {
  return {
    "GET /versions": () => ({ status: 200, body: over.versions ?? { genesis_hash_b64: T.gh, genesis_id: T.gen, build: {} } }),
    "GET /v2/transactions/params": () => ({
      status: 200,
      body: over.params ?? {
        "genesis-hash": T.gh,
        "genesis-id": T.gen,
        "last-round": ROUND,
        "min-fee": 1000,
        fee: 0,
        "consensus-version": "x",
      },
    }),
    [`GET /v2/blocks/${ROUND}`]: () => ({ status: 200, body: over.block ?? { block: { gh: T.gh, gen: T.gen, rnd: ROUND, ts: NOW - 3 } } }),
    "GET *": (req) =>
      req.url?.startsWith("/v2/accounts/") && over.account !== undefined ? { status: 200, body: over.account } : { status: 404, body: {} },
  };
}
const params = (url: string, over: Partial<ConstructorParameters<typeof AlgodChainParamsSource>[0]> = {}) =>
  new AlgodChainParamsSource({ algodUrl: url, timeoutMs: 2000, maxAnchorAgeSec: 60, maxFeePerByte: 0n, nowSec: () => NOW, ...over });
const code = (c: string) => (e: unknown) => e instanceof ChainParamsError && e.code === c;

describe("Task 005.7 AlgodChainParamsSource (TestNet identity, round-based validity)", () => {
  test("TestNet view from /versions + params + anchor block; window derived from rounds", async () => {
    const m = await mock(algodRoutes());
    try {
      const v = await params(m.url).view();
      assert.equal(v.genesisHashB64, T.gh);
      assert.equal(v.anchor.round, ANCHOR_ROUND);
      assert.equal(v.anchor.timeSec, NOW - 3);
      assert.equal(v.minFee, 1000n);
      assert.deepEqual(validityWindow(v, 100n), { firstValid: ANCHOR_ROUND, lastValid: ANCHOR_ROUND + 100n });
      assert.throws(() => validityWindow(v, 1001n));
      assert.deepEqual(
        m.seen.map((s) => s.url),
        ["/versions", "/v2/transactions/params", `/v2/blocks/${ROUND}`],
      );
    } finally {
      await m.close();
    }
  });

  test("validity is from chain rounds, not local wall clock: a different local clock gives the same window", async () => {
    const m = await mock(algodRoutes());
    try {
      const a = await params(m.url, { nowSec: () => NOW }).view();
      const b = await params(m.url, { nowSec: () => NOW + 50 }).view();
      assert.deepEqual(validityWindow(a, 500n), validityWindow(b, 500n));
    } finally {
      await m.close();
    }
  });

  test("genesis mismatch on any endpoint → refused", async () => {
    for (const over of [
      { versions: { genesis_hash_b64: "AAAA", genesis_id: T.gen } },
      { versions: { genesis_hash_b64: T.gh, genesis_id: "devnet-v1" } },
      { params: { "genesis-hash": "AAAA", "genesis-id": T.gen, "last-round": ROUND, "min-fee": 1000, fee: 0 } },
      { block: { block: { gh: "AAAA", gen: T.gen, rnd: ROUND, ts: NOW } } },
    ]) {
      const m = await mock(algodRoutes(over));
      try {
        await assert.rejects(params(m.url).view(), code("CHAIN_WRONG_NETWORK"));
      } finally {
        await m.close();
      }
    }
  });

  test("MainNet is refused explicitly", async () => {
    const m = await mock(algodRoutes({ versions: { genesis_hash_b64: MAINNET_GENESIS_HASH_B64, genesis_id: "mainnet-v1.0" } }));
    try {
      await assert.rejects(params(m.url).view(), code("CHAIN_MAINNET_REFUSED"));
    } finally {
      await m.close();
    }
  });

  test("timeout → refusal (CHAIN_TIMEOUT), no default view", async () => {
    const routes = algodRoutes();
    routes["GET /v2/transactions/params"] = () => ({ status: 200, body: {}, delayMs: 500 });
    const m = await mock(routes);
    try {
      await assert.rejects(params(m.url, { timeoutMs: 50 }).view(), code("CHAIN_TIMEOUT"));
    } finally {
      await m.close();
    }
  });

  test("fee checks, malformed rounds, stale anchor, HTTP errors → refused", async () => {
    const cases: [Parameters<typeof algodRoutes>[0], string][] = [
      [{ params: { "genesis-hash": T.gh, "genesis-id": T.gen, "last-round": ROUND, "min-fee": 999999, fee: 0 } }, "CHAIN_FEE_REFUSED"],
      [{ params: { "genesis-hash": T.gh, "genesis-id": T.gen, "last-round": ROUND, "min-fee": 1000, fee: 25 } }, "CHAIN_FEE_REFUSED"],
      [{ params: { "genesis-hash": T.gh, "genesis-id": T.gen, "last-round": -5, "min-fee": 1000, fee: 0 } }, "CHAIN_MALFORMED"],
      [{ block: { block: { gh: T.gh, gen: T.gen, rnd: ROUND + 1, ts: NOW } } }, "CHAIN_MALFORMED"],
      [{ block: { block: { gh: T.gh, gen: T.gen, rnd: ROUND, ts: NOW - 3600 } } }, "CHAIN_ANCHOR_STALE"],
    ];
    for (const [over, c] of cases) {
      const m = await mock(algodRoutes(over));
      try {
        await assert.rejects(params(m.url).view(), code(c), c);
      } finally {
        await m.close();
      }
    }
    const down = await mock({});
    try {
      await assert.rejects(params(down.url).view(), code("CHAIN_UNAVAILABLE"));
    } finally {
      await down.close();
    }
  });

  test("config: no defaults (timeout required), https only except loopback", () => {
    assert.throws(() => params("http://example.com"));
    assert.throws(() => params("https://user:pw@example.com"));
    assert.throws(() => new AlgodChainParamsSource({ algodUrl: "https://x.example", maxAnchorAgeSec: 60, maxFeePerByte: 0n } as never));
  });

  test("coordinator end to end with the live algod source: round-based firstValid/lastValid in the signed bytes", async () => {
    const m = await mock(algodRoutes());
    try {
      const home = (await import("./helpers.ts")).privateTempDir("payg-live-");
      const c = makeCoordinator({ home, chain: params(m.url) });
      const st = await c.coordinator.pay(intent());
      assert.equal(st.state, "confirmed");
      const rec = (await c.journal.read()).payments[0];
      assert.equal(rec.transaction?.firstValid, ANCHOR_ROUND.toString());
      assert.ok(BigInt(rec.transaction!.lastValid) <= ANCHOR_ROUND + 1000n);
    } finally {
      await m.close();
    }
  });
});

// ---------------------------------------------------------------- provider transport
const payment = (txId = "T".repeat(52)) => ({
  x402Version: 2 as const,
  accepted: {
    scheme: "exact" as const,
    network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe",
    asset: "10458941",
    amount: "50000",
    payTo: RECIPIENT,
  },
  payload: { paymentGroup: ["AAAA", `B${txId}`], paymentIndex: 1 },
});

describe("Task 005.7 HttpProviderTransport (POST /rentals/{id}/activate, PAYMENT-SIGNATURE)", () => {
  const TX = "A".repeat(52);
  const mk = (url: string, timeoutMs = 2000) =>
    new HttpProviderTransport({ timeoutMs, allowedProviderUrls: [url], renterKeyFor: (id) => (id === "r1" ? "renter-key-1" : undefined) });

  test("header is the x402 PAYMENT-SIGNATURE encoding; settled only for the same txId + confirmed", async () => {
    const m = await mock({
      "POST /rentals/r1/activate": () => ({ status: 200, body: { payment: { txId: TX, status: "confirmed" }, accessToken: "tok" } }),
    });
    try {
      const t = mk(m.url);
      const r = await t.activate({ providerUrl: m.url, rentalId: "r1", paymentId: "p1", txId: TX, payment: payment(TX) });
      assert.deepEqual(r, { kind: "settled", txId: TX, evidence: `provider:${TX}` });
      const h = m.seen[0].headers["payment-signature"] as string;
      assert.deepEqual(decodePaymentSignatureHeader(h), payment(TX));
      assert.equal(m.seen[0].headers["x-renter-key"], "renter-key-1");
    } finally {
      await m.close();
    }
  });

  test("responses map conservatively: 202 / other txId / errors / timeout → pending or non-definitive refusal", async () => {
    let next: { status: number; body?: unknown; delayMs?: number } = { status: 202, body: { state: "SETTLING" } };
    const m = await mock({ "POST /rentals/r1/activate": () => next, "GET /rentals/r1": () => next });
    try {
      const t = mk(m.url, 100);
      const go = () => t.activate({ providerUrl: m.url, rentalId: "r1", paymentId: "p1", txId: TX, payment: payment(TX) });
      assert.equal((await go()).kind, "pending");
      next = { status: 200, body: { payment: { txId: "B".repeat(52), status: "confirmed" } } };
      assert.equal((await go()).kind, "pending");
      next = { status: 402, body: { error: "VERIFY_FAILED" } };
      assert.deepEqual(await go(), { kind: "refused", definitive: false, code: "VERIFY_FAILED" });
      next = { status: 502, body: "<html>" };
      assert.deepEqual(await go(), { kind: "refused", definitive: false, code: "HTTP_502" });
      next = { status: 302 };
      assert.deepEqual(await go(), { kind: "pending", reason: "transport_redirect" });
      next = { status: 200, body: {}, delayMs: 400 };
      assert.deepEqual(await go(), { kind: "pending", reason: "transport_timeout" });
      // status: confirmed only for the exact txId
      next = { status: 200, body: { payments: [{ txId: TX, status: "confirmed" }] } };
      assert.equal((await t.status({ providerUrl: m.url, rentalId: "r1", paymentId: "p1", txId: TX })).kind, "settled");
      next = { status: 200, body: { payments: [{ txId: TX, status: "settling" }] } };
      assert.equal((await t.status({ providerUrl: m.url, rentalId: "r1", paymentId: "p1", txId: TX })).kind, "pending");
    } finally {
      await m.close();
    }
  });

  test("exact identity across retries: the same header bytes are resent; a different payload for the txId is refused", async () => {
    const m = await mock({ "POST /rentals/r1/activate": () => ({ status: 202, body: {} }) });
    try {
      const t = mk(m.url);
      for (let k = 0; k < 3; k++) await t.activate({ providerUrl: m.url, rentalId: "r1", paymentId: "p1", txId: TX, payment: payment(TX) });
      const hs = m.seen.map((s) => s.headers["payment-signature"]);
      assert.equal(new Set(hs).size, 1);
      const other = payment(TX);
      other.payload.paymentGroup[1] = "CHANGED";
      await assert.rejects(t.activate({ providerUrl: m.url, rentalId: "r1", paymentId: "p1", txId: TX, payment: other }));
      assert.equal(m.seen.length, 3, "nothing sent for the altered payload");
    } finally {
      await m.close();
    }
  });

  test("provider allow-list, rentalId shape and renter credential are enforced before any request", async () => {
    const m = await mock({});
    try {
      const t = mk(m.url);
      await assert.rejects(
        t.activate({ providerUrl: "http://127.0.0.1:1", rentalId: "r1", paymentId: "p", txId: TX, payment: payment(TX) }),
      );
      await assert.rejects(t.activate({ providerUrl: m.url, rentalId: "../x", paymentId: "p", txId: TX, payment: payment(TX) }));
      await assert.rejects(t.activate({ providerUrl: m.url, rentalId: "r2", paymentId: "p", txId: TX, payment: payment(TX) }));
      assert.equal(m.seen.length, 0);
    } finally {
      await m.close();
    }
  });

  test("with X402ProviderSubmitter + coordinator: pending, then recovery resends the IDENTICAL bytes (no re-sign)", async () => {
    const sent: string[] = [];
    let answer = 202;
    let currentTx = "";
    const fetchImpl: FetchLike = async (url, init) => {
      assert.ok(url.startsWith(`${PROVIDER}/rentals/`));
      if (init.method === "POST") {
        sent.push((init.headers as Record<string, string>)["PAYMENT-SIGNATURE"]);
        const body = answer === 200 ? { payment: { txId: currentTx, status: "confirmed" } } : { state: "SETTLING" };
        return new Response(JSON.stringify(body), { status: answer });
      }
      const st = answer === 200 ? "confirmed" : "settling";
      return new Response(JSON.stringify({ payments: [{ txId: currentTx, status: st }] }), { status: 200 });
    };
    const transport = new HttpProviderTransport({ timeoutMs: 1000, allowedProviderUrls: [PROVIDER], renterKeyFor: () => "k", fetchImpl });
    const { privateTempDir } = await import("./helpers.ts");
    const home = privateTempDir("payg-live-tr-");
    const key = new UnlockedKey(ephemeralTestSeed(), PAYER);
    const backend = new KeystoreSigningBackend(key);
    const base = makeCoordinator({ home, backend });
    const c = makeCoordinator({ home, backend, submitter: new X402ProviderSubmitter(base.journal, transport) });
    await assert.rejects(c.coordinator.pay(intent()), (e: any) => e?.code === "PAYMENT_UNKNOWN");
    const rec = (await c.journal.read()).payments[0];
    currentTx = rec.signature!.txId;
    await assert.rejects(c.coordinator.recoverAll()); // still pending at the provider: stays unknown
    await assert.rejects(c.coordinator.pay(intent())); // the agent retries the same intent: same bytes, no re-sign
    answer = 200;
    const out = await c.coordinator.recoverAll();
    assert.equal(out[0]?.state, "confirmed");
    assert.ok(sent.length >= 1);
    assert.equal(new Set(sent).size, 1, "same PAYMENT-SIGNATURE bytes across every delivery");
    assert.deepEqual(JSON.parse(Buffer.from(sent[0], "base64").toString()).payload.paymentGroup, rec.signature!.paymentGroupB64);
    const after = (await c.journal.read()).payments[0];
    assert.equal(after.signature!.signedTxnB64, rec.signature!.signedTxnB64, "never re-signed");
    assert.equal(after.signature!.txId, rec.signature!.txId);
    key.lock();
  });
});

// ---------------------------------------------------------------- indexer
describe("Task 005.7 HttpIndexerSearchClient (A1.1 authoritative absence preserved)", () => {
  const TXID = "Q".repeat(52);
  const intentT = intent();
  const idxRoutes = (search: Handler, blockGh = T.gh): Record<string, Handler> => ({
    "GET /health": () => ({ status: 200, body: { round: 900, "is-migrating": false, "db-available": true } }),
    "GET /v2/blocks/900": () => ({ status: 200, body: { "genesis-hash": blockGh, round: 900 } }),
    "GET /v2/transactions": search,
  });
  const observe = async (routes: Record<string, Handler>, first = "100", last = "200") => {
    const m = await mock(routes);
    try {
      const ev = new IndexerChainEvidence(new HttpIndexerSearchClient({ indexerUrl: m.url, timeoutMs: 200 }));
      const o = await ev.observe({ intent: intentT, txId: TXID, firstValidRound: first, lastValidRound: last });
      return { o, seen: m.seen };
    } finally {
      await m.close();
    }
  };

  test("empty result with current-round past lastValid (same response) → absent, final", async () => {
    const { o, seen } = await observe(idxRoutes(() => ({ status: 200, body: { "current-round": 250, transactions: [] } })));
    assert.deepEqual(o, { status: "absent", observedRound: "250", searchedFromRound: "100", searchedToRound: "200" });
    assert.equal(
      (
        await askChain(
          new (class {
            observe = async () => o;
          })(),
          { intent: intentT, txId: TXID, firstValidRound: "100", lastValidRound: "200" },
        )
      ).verdict,
      "absent_final",
    );
    const q = new URL(`http://x${seen.at(-1)!.url}`).searchParams;
    assert.deepEqual([q.get("txid"), q.get("min-round"), q.get("max-round")], [TXID, "100", "200"]);
  });

  test("lagging indexer (current-round ≤ lastValid) → not final", async () => {
    const { o } = await observe(idxRoutes(() => ({ status: 200, body: { "current-round": 150, transactions: [] } })));
    assert.equal(o.status, "absent");
    const v = (
      await askChain(
        new (class {
          observe = async () => o;
        })(),
        { intent: intentT, txId: TXID, firstValidRound: "100", lastValidRound: "200" },
      )
    ).verdict;
    assert.notEqual(v, "absent_final");
  });

  test("404, 5xx, timeout, partial (next-token), missing current-round, wrong network → unknown", async () => {
    const bad: Record<string, Handler>[] = [
      idxRoutes(() => ({ status: 404, body: { message: "no transactions found" } })),
      idxRoutes(() => ({ status: 500, body: {} })),
      idxRoutes(() => ({ status: 200, body: { "current-round": 250, transactions: [] }, delayMs: 600 })),
      idxRoutes(() => ({ status: 200, body: { "current-round": 250, transactions: [], "next-token": "abc" } })),
      idxRoutes(() => ({ status: 200, body: { transactions: [] } })),
      idxRoutes(() => ({ status: 200, body: { "current-round": 250, transactions: [] } }), MAINNET_GENESIS_HASH_B64),
      idxRoutes(() => ({ status: 200, body: { "current-round": 250, transactions: [] } }), "AAAA"),
      {
        ...idxRoutes(() => ({ status: 200, body: { "current-round": 250, transactions: [] } })),
        "GET /health": () => ({ status: 200, body: { round: 900, "is-migrating": true, "db-available": true } }),
      },
      idxRoutes(() => ({ status: 200, body: { "current-round": 250, transactions: [{ id: "Z".repeat(52), "confirmed-round": 120 }] } })),
      idxRoutes(() => ({ status: 200, body: { "current-round": 250, transactions: [{ id: TXID, "confirmed-round": 300 }] } })),
    ];
    for (const r of bad) assert.equal((await observe(r)).o.status, "unknown");
  });

  test("present only for the exact txid inside the searched range", async () => {
    const { o } = await observe(
      idxRoutes(() => ({ status: 200, body: { "current-round": 250, transactions: [{ id: TXID, "confirmed-round": 150 }] } })),
    );
    assert.equal(o.status, "present");
  });
});

// ---------------------------------------------------------------- facilitator
describe("Task 005.7 HttpFacilitatorAdapter (Phase 0 x402 verify/settle)", () => {
  const req: X402Requirements = {
    scheme: "exact",
    network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe",
    asset: "10458941",
    amount: "50000",
    payTo: RECIPIENT,
    maxTimeoutSeconds: 60,
  };
  const TX = "S".repeat(52);

  test("wire format matches @x402/core HTTPFacilitatorClient", async () => {
    const m = await mock({
      "POST /verify": () => ({ status: 200, body: { isValid: true, payer: PAYER } }),
      "POST /settle": () => ({ status: 200, body: { success: true, transaction: TX, network: req.network } }),
    });
    try {
      const a = new HttpFacilitatorAdapter({ facilitatorUrl: m.url, timeoutMs: 1000 });
      assert.deepEqual(await a.verify(payment(TX), req), { kind: "valid", payer: PAYER });
      assert.deepEqual(await a.settle(payment(TX), req, TX), { kind: "settled", txId: TX });
      const ref = new HTTPFacilitatorClient({ url: m.url });
      await ref.verify(payment(TX) as never, req as never);
      await ref.settle(payment(TX) as never, req as never);
      assert.deepEqual(JSON.parse(m.seen[0].body.toString()), JSON.parse(m.seen[2].body.toString()));
      assert.deepEqual(JSON.parse(m.seen[1].body.toString()), JSON.parse(m.seen[3].body.toString()));
    } finally {
      await m.close();
    }
  });

  test("settle: only success + same txId counts; everything else is unknown (no retry)", async () => {
    let next: { status: number; body?: unknown; delayMs?: number } = { status: 200, body: { success: true, transaction: "O".repeat(52) } };
    const m = await mock({ "POST /settle": () => next, "POST /verify": () => next });
    try {
      const a = new HttpFacilitatorAdapter({ facilitatorUrl: m.url, timeoutMs: 100 });
      assert.equal((await a.settle(payment(TX), req, TX)).kind, "unknown");
      next = { status: 200, body: { success: false, errorReason: "insufficient_funds" } };
      assert.equal((await a.settle(payment(TX), req, TX)).kind, "unknown");
      next = { status: 500, body: {} };
      assert.equal((await a.settle(payment(TX), req, TX)).kind, "unknown");
      next = { status: 200, body: {}, delayMs: 400 };
      assert.deepEqual(await a.settle(payment(TX), req, TX), { kind: "unknown", reason: "settle_timeout" });
      next = { status: 200, body: { isValid: false, invalidReason: "bad sig" } };
      assert.deepEqual(await a.verify(payment(TX), req), { kind: "invalid", reason: "badsig" });
      const settles = m.seen.filter((s) => s.url === "/settle").length;
      assert.equal(settles, 4, "one request per settle call");
      await assert.rejects(a.settle(payment(TX), { ...req, network: "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k" }, TX));
    } finally {
      await m.close();
    }
  });
});

// ---------------------------------------------------------------- USDC opt-in + readiness
describe("Task 005.7 USDC ASA 10458941 opt-in builder and account readiness", () => {
  const view = { genesisHashB64: T.gh, genesisId: T.gen, anchor: { round: ANCHOR_ROUND, timeSec: NOW }, minFee: 1000n, feePerByte: 0n };

  test("builder: 0-amount axfer to self, TestNet, USDC, round-based window; validator accepts it", () => {
    const { unsignedTxnB64, txId } = buildUsdcOptIn(PAYER, view);
    const t = decodeTransaction(new Uint8Array(Buffer.from(unsignedTxnB64, "base64")));
    assert.equal(t.sender.toString(), PAYER);
    assert.equal(t.assetTransfer?.receiver.toString(), PAYER);
    assert.equal(t.assetTransfer?.amount, 0n);
    assert.equal(t.assetTransfer?.assetId, 10458941n);
    assert.equal(t.firstValid, ANCHOR_ROUND);
    assert.equal(t.lastValid, ANCHOR_ROUND + 100n);
    assert.equal(validateUsdcOptIn(unsignedTxnB64, PAYER).txId, txId);
  });

  test("validator refuses: other receiver, amount, asset, MainNet, rekey/close, bad address, non-canonical", () => {
    const base = decodeTransaction(new Uint8Array(Buffer.from(buildUsdcOptIn(PAYER, view).unsignedTxnB64, "base64")));
    const enc = (t: Transaction) => Buffer.from(encodeTransactionRaw(t)).toString("base64");
    const at = base.assetTransfer!;
    const variants: Transaction[] = [
      new Transaction({
        ...base,
        assetTransfer: {
          ...at,
          receiver: Address.fromString(RECIPIENT),
        },
      }),
      new Transaction({ ...base, assetTransfer: { ...at, amount: 1n } }),
      new Transaction({ ...base, assetTransfer: { ...at, assetId: 31566704n } }),
      new Transaction({ ...base, genesisHash: new Uint8Array(Buffer.from(MAINNET_GENESIS_HASH_B64, "base64")), genesisId: "mainnet-v1.0" }),
      new Transaction({ ...base, rekeyTo: Address.fromString(RECIPIENT) }),
      new Transaction({ ...base, assetTransfer: { ...at, closeRemainderTo: Address.fromString(RECIPIENT) } }),
      new Transaction({ ...base, lastValid: base.firstValid + 2000n }),
    ];
    for (const v of variants) assert.throws(() => validateUsdcOptIn(enc(v), PAYER), OptInError);
    const good = enc(base);
    assert.throws(() => validateUsdcOptIn(good, RECIPIENT), OptInError, "sender must be the account");
    assert.throws(() => validateUsdcOptIn(`${good}AA==`, PAYER), OptInError);
    assert.throws(() => buildUsdcOptIn(`${PAYER.slice(0, -1)}${PAYER.endsWith("A") ? "B" : "A"}`, view), OptInError, "checksum");
    assert.throws(() => buildUsdcOptIn(PAYER, { ...view, genesisHashB64: MAINNET_GENESIS_HASH_B64 }), OptInError);
  });

  const acct = (over: Record<string, unknown> = {}) => ({
    address: PAYER,
    amount: 500_000,
    "min-balance": 200_000,
    assets: [{ "asset-id": 10458941, amount: 100_000, "is-frozen": false }],
    ...over,
  });
  const readiness = async (account: unknown, need = 50_000n, algodOver = {}) => {
    const m = await mock(algodRoutes({ account, ...algodOver }));
    try {
      const p = params(m.url);
      return await new UsdcAccountReadiness({ algodUrl: m.url, timeoutMs: 1000, params: p, feeReserve: 2000n }).check(PAYER, need);
    } finally {
      await m.close();
    }
  };

  test("readiness: ready / not funded / below MBR / not opted in / frozen / insufficient USDC / unknown", async () => {
    assert.equal((await readiness(acct())).status, "ready");
    assert.deepEqual(await readiness(acct({ amount: 0, assets: [] })), {
      status: "not_ready",
      reasons: ["account_not_funded", "not_opted_in_usdc"],
    });
    assert.deepEqual(await readiness(acct({ amount: 201_000 })), { status: "not_ready", reasons: ["algo_below_min_balance_plus_reserve"] });
    assert.deepEqual(await readiness(acct({ assets: [] })), { status: "not_ready", reasons: ["not_opted_in_usdc"] });
    assert.deepEqual(await readiness(acct({ assets: [{ "asset-id": 10458941, amount: 100_000, "is-frozen": true }] })), {
      status: "not_ready",
      reasons: ["usdc_frozen"],
    });
    assert.deepEqual(await readiness(acct(), 100_001n), { status: "not_ready", reasons: ["usdc_below_needed"] });
    assert.equal((await readiness(acct({ address: RECIPIENT }))).status, "unknown");
    assert.equal((await readiness(undefined)).status, "unknown"); // 404
    assert.equal(
      (await readiness(acct(), 1n, { versions: { genesis_hash_b64: MAINNET_GENESIS_HASH_B64, genesis_id: "mainnet-v1.0" } })).status,
      "unknown",
    );
  });

  test("runUsdcOptIn (PR #10) against a MOCK algod: coordinator → GuardedSigner → keystore backend, one POST, confirmed, key locked", async () => {
    const posted: Buffer[] = [];
    const routes = algodRoutes({ account: acct({ assets: [] }) });
    let submittedTxId = "";
    routes["POST /v2/transactions"] = (_r, body) => {
      posted.push(body);
      submittedTxId = decodeSignedTransaction(new Uint8Array(body)).txn.txId();
      return { status: 200, body: { txId: submittedTxId } };
    };
    const accounts = routes["GET *"];
    routes["GET *"] = (req, body) =>
      req.url?.startsWith("/v2/transactions/pending/")
        ? { status: 200, body: { "confirmed-round": Number(ROUND) + 1 } }
        : (accounts as Handler)(req, body);
    const m = await mock(routes);
    try {
      const key = new UnlockedKey(ephemeralTestSeed(), PAYER);
      const p = params(m.url);
      const out = await runUsdcOptIn({
        account: PAYER,
        journalHome: tempHome(),
        backend: lockingKeystoreBackend(key),
        chain: p,
        readiness: new UsdcAccountReadiness({ algodUrl: m.url, timeoutMs: 1000, params: p, feeReserve: 1000n }),
        submitter: new AlgodOptInSubmitter({ algodUrl: m.url, timeoutMs: 1000 }),
        nowSec: () => NOW,
        log: { info() {}, warn() {} },
      });
      assert.deepEqual(out, { kind: "confirmed", txId: submittedTxId, recovered: false });
      assert.ok(key.locked);
      assert.equal(posted.length, 1);
      const stx = decodeSignedTransaction(new Uint8Array(posted[0]));
      assert.equal(stx.txn.assetTransfer?.amount, 0n);
      assert.equal(stx.txn.assetTransfer?.receiver.toString(), PAYER);
      assert.equal(stx.txn.assetTransfer?.assetId, 10458941n);
    } finally {
      await m.close();
    }
  });

  test("runUsdcOptIn refuses an unfunded account and does nothing when already opted in", async () => {
    for (const [account, kind] of [
      [acct({ amount: 0, assets: [] }), "refused"],
      [acct(), "already_opted_in"],
    ] as const) {
      const m = await mock(algodRoutes({ account }));
      try {
        const key = new UnlockedKey(ephemeralTestSeed(), PAYER);
        const p = params(m.url);
        const out = await runUsdcOptIn({
          account: PAYER,
          journalHome: tempHome(),
          backend: lockingKeystoreBackend(key),
          chain: p,
          readiness: new UsdcAccountReadiness({ algodUrl: m.url, timeoutMs: 1000, params: p, feeReserve: 1000n }),
          submitter: new AlgodOptInSubmitter({ algodUrl: m.url, timeoutMs: 1000 }),
          nowSec: () => NOW,
          log: { info() {}, warn() {} },
        });
        key.lock();
        assert.equal(out.kind, kind);
        assert.ok(!m.seen.some((s) => s.method === "POST"));
      } finally {
        await m.close();
      }
    }
  });

  test("operator CLI refuses without the Gate E1 approval flag or arguments (no file, no network)", () => {
    const cli = `${ROOT}/apps/rental-mcp/src/cli/usdc-optin.ts`;
    const run = (...a: string[]) =>
      spawnSync(process.execPath, ["--import", "tsx", cli, ...a], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
    const a = run("--keystore", "/nonexistent", "--confirm-address", PAYER, "--algod", "https://example.invalid", "--timeout-ms", "1000");
    assert.equal(a.status, 2);
    assert.match(a.stderr, /Gate E1/);
    const b = run("--i-have-gate-e1-approval");
    assert.equal(b.status, 2);
    const c = run("--i-have-gate-e1-approval", "--passphrase", "x");
    assert.equal(c.status, 2);
    // PR #10: the journal home is mandatory (no journal → no opt-in)
    const d = run(
      "--i-have-gate-e1-approval",
      "--keystore",
      "/nonexistent",
      "--confirm-address",
      PAYER,
      "--algod",
      "https://example.invalid",
      "--timeout-ms",
      "1000",
    );
    assert.equal(d.status, 2);
    assert.match(d.stderr, /--journal-home/);
  });
});

describe("Task 005.7 createLiveAdapters (explicit, TestNet-only wiring)", () => {
  const base = {
    network: "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe",
    live: true as const,
    algodUrl: "https://algod.example",
    indexerUrl: "https://indexer.example",
    facilitatorUrl: "https://facilitator.example",
    providerUrls: ["https://provider.example"],
    timeoutMs: 5000,
    maxAnchorAgeSec: 60,
    maxFeePerByte: 0n,
    feeReserve: 1000n,
    renterKeyFor: () => undefined,
  };
  test("assembles all adapters from explicit config without any network call", () => {
    let calls = 0;
    const a = createLiveAdapters({
      ...base,
      fetchImpl: async () => {
        calls++;
        return new Response("{}");
      },
    });
    assert.ok(a.chainParams && a.chainEvidence && a.transport && a.facilitator && a.readiness);
    assert.equal(calls, 0);
  });
  test("refuses: not explicitly live, non-TestNet network, missing URL/timeout, http non-loopback", () => {
    assert.throws(() => createLiveAdapters({ ...base, live: undefined } as never));
    assert.throws(() => createLiveAdapters({ ...base, network: "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k" }));
    assert.throws(() => createLiveAdapters({ ...base, algodUrl: "" }));
    assert.throws(() => createLiveAdapters({ ...base, timeoutMs: undefined } as never));
    assert.throws(() => createLiveAdapters({ ...base, indexerUrl: "http://indexer.example" }));
  });
});

describe("Task 005.7 TestNet genesis constant", () => {
  test("MCP TestNet genesis hash equals @x402/avm ALGORAND_TESTNET_GENESIS_HASH", async () => {
    const { ALGORAND_TESTNET_GENESIS_HASH } = await import("@x402/avm");
    assert.equal(TESTNET_GENESIS_HASH_B64, ALGORAND_TESTNET_GENESIS_HASH);
  });
});
