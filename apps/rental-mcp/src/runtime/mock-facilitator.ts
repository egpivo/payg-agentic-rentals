// Task 010.1 (Gate D1): loopback MOCK facilitator + algod + indexer for local runs.
//
// One HTTP server on 127.0.0.1 that a provider (rental-server, composite) uses as FACILITATOR_URL,
// ALGOD_URL and INDEXER_URL in mock mode. It settles nothing anywhere: "settle" records the
// payment in an in-memory mock ledger (and, if configured, an append-only JSONL evidence file).
//
// Verification is real, not a stub: the payment transaction in the x402 paymentGroup must be a
// canonical single-signature axfer on the pinned (TestNet-identifier) genesis, with a valid
// Ed25519 signature by its sender, paying exactly the required asset/amount to the required payTo.
// Settle is idempotent per txId (a repeated settle returns the original evidence and is counted).
// Evidence is deterministic: rounds are assigned sequentially from MOCK_FIRST_ROUND in settle order.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { decodeSignedTransaction } from "@algorandfoundation/algokit-utils/transact";
import { isValidAlgorandAddress } from "../config.ts";
import { verifyAlgorandSignature } from "../payments/index.ts";
import { MOCK_NETWORK } from "./mock-runtime.ts";
import { MOCK_GENESIS_HASH_B64 } from "./mock-signing.ts";

/** Fee payer advertised in /supported (random-derived address; no key exists for it here). */
export const MOCK_FEE_PAYER = "ZMFK2OI7ZBD2U27ISERZC4S6LKM6WMFJPZQ4MYNJDZ2VNBNMBA67RA22AA";
export const MOCK_FIRST_ROUND = 2_000_000;

export interface MockSettlement {
  seq: number;
  txId: string;
  payer: string;
  receiver: string;
  assetId: string;
  amount: string;
  confirmedRound: number;
  roundTime: number;
  /** sha256 of the base64 signed payment transaction exactly as received (byte-identity evidence). */
  signedTxnSha256: string;
}

export interface MockFacilitatorOptions {
  /** Port on 127.0.0.1 (0 = any free port). The host is never configurable. */
  port: number;
  /** Optional append-only JSONL file with every verify/settle decision. */
  evidenceFile?: string;
  nowSec?: () => number;
  /**
   * TEST/DRILL ONLY: hold every first-time settle until POST /_mock/release-settle. `onHeld` is
   * called when a settle is parked (used to kill a client at a deterministic point). No sleeps.
   * Without holdSettle, POST /_mock/hold-next-settle {"count":N} holds only the next N first-time
   * settles (Task 010.2: one payment inside a running multi-process topology).
   */
  holdSettle?: boolean;
  onHeld?: (txId: string) => void;
}

type Check = { ok: true; s: Omit<MockSettlement, "seq" | "confirmedRound" | "roundTime"> } | { ok: false; reason: string };

function checkPayment(body: any): Check {
  const p = body?.paymentPayload;
  const req = body?.paymentRequirements;
  const inner = p?.payload;
  if (!p || !req || !inner || !Array.isArray(inner.paymentGroup)) return { ok: false, reason: "invalid_payload" };
  if (p.x402Version !== 2 || req.network !== MOCK_NETWORK || p.accepted?.network !== MOCK_NETWORK)
    return { ok: false, reason: "invalid_network" };
  const i = inner.paymentIndex;
  if (!Number.isInteger(i) || i < 0 || i >= inner.paymentGroup.length) return { ok: false, reason: "invalid_payload" };
  let s: ReturnType<typeof decodeSignedTransaction>;
  try {
    s = decodeSignedTransaction(new Uint8Array(Buffer.from(String(inner.paymentGroup[i]), "base64")));
  } catch {
    return { ok: false, reason: "invalid_transaction" };
  }
  const t = s.txn;
  if (s.sig?.length !== 64 || s.msig || s.lsig || s.authAddress) return { ok: false, reason: "invalid_signature_form" };
  if (!t.genesisHash || Buffer.from(t.genesisHash).toString("base64") !== MOCK_GENESIS_HASH_B64)
    return { ok: false, reason: "invalid_network" };
  const at = t.assetTransfer;
  if (t.type !== "axfer" || !at || t.rekeyTo || at.closeRemainderTo || at.assetSender) return { ok: false, reason: "invalid_transaction" };
  if (!verifyAlgorandSignature(t, s.sig as Uint8Array)) return { ok: false, reason: "invalid_signature" };
  if (at.receiver.toString() !== req.payTo) return { ok: false, reason: "wrong_receiver" };
  if (at.assetId.toString() !== String(req.asset)) return { ok: false, reason: "wrong_asset" };
  if (at.amount.toString() !== String(req.amount)) return { ok: false, reason: "wrong_amount" };
  return {
    ok: true,
    s: {
      signedTxnSha256: createHash("sha256").update(String(inner.paymentGroup[i])).digest("hex"),
      txId: t.txId(),
      payer: t.sender.toString(),
      receiver: at.receiver.toString(),
      assetId: at.assetId.toString(),
      amount: at.amount.toString(),
    },
  };
}

const readJson = (req: IncomingMessage) =>
  new Promise<any>((resolve) => {
    let b = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      b += c;
      if (b.length > 1_000_000) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(b));
      } catch {
        resolve(null);
      }
    });
  });

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

export async function startMockFacilitator(opts: MockFacilitatorOptions) {
  if (!isValidAlgorandAddress(MOCK_FEE_PAYER)) throw new Error("mock fee payer is not a valid address");
  const nowSec = opts.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const ledger = new Map<string, MockSettlement>();
  const audit = {
    verify: [] as { txId: string | null; isValid: boolean; reason?: string }[],
    settle: [] as { txId: string | null; success: boolean; replay?: true; reason?: string }[],
  };
  const record = (kind: "verify" | "settle", entry: Record<string, unknown>) => {
    if (opts.evidenceFile) appendFileSync(opts.evidenceFile, `${JSON.stringify({ kind, at: nowSec(), ...entry })}\n`, { mode: 0o600 });
  };
  const round = () => MOCK_FIRST_ROUND + ledger.size;
  const held: (() => void)[] = [];
  /** Task 010.2 drills: number of upcoming first-time settles to hold (armed via POST /_mock/hold-next-settle). */
  let holdNext = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    try {
      // ---- facilitator
      if (req.method === "GET" && path === "/supported")
        return send(res, 200, {
          kinds: [{ x402Version: 2, scheme: "exact", network: MOCK_NETWORK, extra: { feePayer: MOCK_FEE_PAYER } }],
          extensions: [],
          signers: {},
        });
      if (req.method === "POST" && (path === "/verify" || path === "/settle")) {
        const c = checkPayment(await readJson(req));
        if (path === "/verify") {
          const e = c.ok ? { txId: c.s.txId, isValid: true } : { txId: null, isValid: false, reason: c.reason };
          audit.verify.push(e);
          record("verify", e);
          return send(res, 200, c.ok ? { isValid: true, payer: c.s.payer } : { isValid: false, invalidReason: c.reason });
        }
        if (!c.ok) {
          const e = { txId: null, success: false, reason: c.reason };
          audit.settle.push(e);
          record("settle", e);
          return send(res, 200, { success: false, errorReason: c.reason, transaction: "", network: MOCK_NETWORK });
        }
        if ((opts.holdSettle || holdNext > 0) && !ledger.has(c.s.txId)) {
          if (!opts.holdSettle) holdNext--;
          await new Promise<void>((resolve) => {
            held.push(resolve);
            opts.onHeld?.(c.s.txId);
          });
        }
        const prior = ledger.get(c.s.txId);
        const settled = prior ?? { ...c.s, seq: ledger.size + 1, confirmedRound: round() + 1, roundTime: nowSec() };
        if (!prior) ledger.set(settled.txId, settled);
        const e = { txId: settled.txId, success: true, ...(prior ? { replay: true as const } : {}) };
        audit.settle.push(e);
        record("settle", { ...e, settlement: settled });
        return send(res, 200, { success: true, transaction: settled.txId, network: MOCK_NETWORK, payer: settled.payer });
      }
      // ---- algod (identity + pending lookup only)
      if (req.method === "GET" && path === "/v2/transactions/params")
        return send(res, 200, {
          "consensus-version": "mock",
          fee: 0,
          "genesis-hash": MOCK_GENESIS_HASH_B64,
          "genesis-id": "testnet-v1.0",
          "last-round": round(),
          "min-fee": 1000,
        });
      if (req.method === "GET" && path.startsWith("/v2/transactions/pending/")) return send(res, 404, { message: "not found" });
      // ---- indexer
      if (req.method === "GET" && path === "/health")
        return send(res, 200, { round: round(), "is-migrating": false, "db-available": true });
      if (req.method === "GET" && path.startsWith("/v2/blocks/")) {
        const r = Number(path.slice("/v2/blocks/".length));
        return send(res, 200, { round: r, "genesis-hash": MOCK_GENESIS_HASH_B64 });
      }
      if (req.method === "GET" && path === "/v2/transactions") {
        const t = ledger.get(url.searchParams.get("txid") ?? "");
        const txs = t
          ? [
              {
                id: t.txId,
                "tx-type": "axfer",
                "confirmed-round": t.confirmedRound,
                "round-time": t.roundTime,
                sender: t.payer,
                "genesis-hash": MOCK_GENESIS_HASH_B64,
                "asset-transfer-transaction": { receiver: t.receiver, "asset-id": Number(t.assetId), amount: Number(t.amount) },
              },
            ]
          : [];
        return send(res, 200, { "current-round": round(), transactions: txs });
      }
      // ---- drill control (mock only, Task 010.2): hold the next N first-time settles
      if (req.method === "POST" && path === "/_mock/hold-next-settle") {
        const n = Number((await readJson(req))?.count ?? 1);
        if (!Number.isInteger(n) || n < 0 || n > 100) return send(res, 400, { message: "count must be an integer 0..100" });
        holdNext = n;
        return send(res, 200, { armed: n });
      }
      // ---- drill control (mock only): release every held settle
      if (req.method === "POST" && path === "/_mock/release-settle") {
        const n = held.length;
        for (const r of held.splice(0)) r();
        return send(res, 200, { released: n });
      }
      // ---- audit (mock only)
      if (req.method === "GET" && path === "/_mock/evidence")
        return send(res, 200, { mode: "mock", network: MOCK_NETWORK, settlements: [...ledger.values()], calls: audit, held: held.length });
      return send(res, 404, { message: "not mocked" });
    } catch {
      return send(res, 500, { message: "mock facilitator error" });
    }
  });
  await new Promise<void>((r) => server.listen(opts.port, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    ledger,
    audit,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
