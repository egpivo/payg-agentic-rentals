// Production ChainParamsSource over algod HTTP (Task 005.7, component 1).
//
// view() makes three GETs against ONE configured algod and refuses (throws ChainParamsError) on any
// doubt; there are no defaults and no fallbacks:
//   GET /versions                  → genesis_hash_b64, genesis_id         (network identity)
//   GET /v2/transactions/params    → genesis-hash, genesis-id, last-round, min-fee, fee
//   GET /v2/blocks/{last-round}    → block.gh, block.gen, block.rnd, block.ts  (anchor timestamp)
// All three must name Algorand TestNet (genesis hash AND id). MainNet is refused by name.
// The anchor is a chain round and THAT block's timestamp; firstValid/lastValid are derived from
// rounds (buildPaymentGroup / validityWindow), never from local wall-clock time. Local time is used
// only to refuse an anchor that is from the future or stale (a stalled or lagging node).
// Fees: min-fee must be in [1000, MAX_FEE_PER_TXN]; fee-per-byte must be ≤ maxFeePerByte (a
// congested network is refused rather than overpaid).
import type { ChainParamsSource, ChainView } from "../algorand.ts";
import { MAX_FEE_PER_TXN, MAX_TXN_LIFETIME_ROUNDS } from "../algorand.ts";
import { MAINNET_GENESIS_HASH_B64, TESTNET_GENESIS_HASH_B64, TESTNET_GENESIS_ID } from "../keystore.ts";
import { asUint, checkBaseUrl, checkTimeout, defaultFetch, type FetchLike, LiveHttpError, requestJson } from "./http.ts";

export type ChainParamsErrorCode =
  | "CHAIN_TIMEOUT"
  | "CHAIN_UNAVAILABLE"
  | "CHAIN_WRONG_NETWORK"
  | "CHAIN_MAINNET_REFUSED"
  | "CHAIN_MALFORMED"
  | "CHAIN_FEE_REFUSED"
  | "CHAIN_ANCHOR_STALE";
export class ChainParamsError extends Error {
  override readonly name = "ChainParamsError";
  constructor(
    readonly code: ChainParamsErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface AlgodConfig {
  algodUrl: string;
  timeoutMs: number;
  /** Refuse an anchor block older than this many seconds (stalled node). */
  maxAnchorAgeSec: number;
  /** Refuse when the suggested fee-per-byte exceeds this (congestion). */
  maxFeePerByte: bigint;
  fetchImpl?: FetchLike;
  nowSec?: () => number;
}

const fail = (code: ChainParamsErrorCode, msg: string): never => {
  throw new ChainParamsError(code, msg);
};

function checkGenesis(hash: unknown, id: unknown, where: string) {
  if (typeof hash !== "string" || typeof id !== "string") fail("CHAIN_MALFORMED", `${where}: genesis identity missing`);
  if (hash === MAINNET_GENESIS_HASH_B64) fail("CHAIN_MAINNET_REFUSED", `${where}: MainNet is refused`);
  if (hash !== TESTNET_GENESIS_HASH_B64 || id !== TESTNET_GENESIS_ID) fail("CHAIN_WRONG_NETWORK", `${where}: not Algorand TestNet`);
}

export class AlgodChainParamsSource implements ChainParamsSource {
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;

  constructor(private readonly cfg: AlgodConfig) {
    this.url = checkBaseUrl(cfg.algodUrl, "algod");
    this.timeoutMs = checkTimeout(cfg.timeoutMs, "algod");
    if (!Number.isSafeInteger(cfg.maxAnchorAgeSec) || cfg.maxAnchorAgeSec < 1) throw new Error("maxAnchorAgeSec is required");
    if (typeof cfg.maxFeePerByte !== "bigint" || cfg.maxFeePerByte < 0n) throw new Error("maxFeePerByte is required");
    this.fetchImpl = cfg.fetchImpl ?? defaultFetch;
    this.now = cfg.nowSec ?? (() => Math.floor(Date.now() / 1000));
  }

  private async get(path: string): Promise<Record<string, any>> {
    let r: Awaited<ReturnType<typeof requestJson>>;
    try {
      r = await requestJson(this.fetchImpl, `${this.url}${path}`, this.timeoutMs);
    } catch (e) {
      if (e instanceof LiveHttpError && e.code === "TIMEOUT") return fail("CHAIN_TIMEOUT", `algod ${path} timed out`);
      return fail("CHAIN_UNAVAILABLE", `algod ${path} unavailable`);
    }
    if (r.status !== 200) fail("CHAIN_UNAVAILABLE", `algod ${path} returned ${r.status}`);
    if (!r.body || typeof r.body !== "object" || Array.isArray(r.body)) fail("CHAIN_MALFORMED", `algod ${path}: body is not an object`);
    return r.body as Record<string, any>;
  }

  /** Network identity only (GET /versions + /v2/transactions/params). */
  async verifyNetwork(): Promise<void> {
    const v = await this.get("/versions");
    checkGenesis(v.genesis_hash_b64, v.genesis_id, "/versions");
  }

  async view(): Promise<ChainView> {
    const v = await this.get("/versions");
    checkGenesis(v.genesis_hash_b64, v.genesis_id, "/versions");
    const p = await this.get("/v2/transactions/params");
    checkGenesis(p["genesis-hash"], p["genesis-id"], "/v2/transactions/params");
    const round = asUint(p["last-round"]);
    const minFee = asUint(p["min-fee"]);
    const feePerByte = asUint(p.fee);
    if (round === null || round < 1n || minFee === null || feePerByte === null) fail("CHAIN_MALFORMED", "params fields missing");
    if ((minFee as bigint) < 1000n || (minFee as bigint) > MAX_FEE_PER_TXN) fail("CHAIN_FEE_REFUSED", "min-fee out of accepted range");
    if ((feePerByte as bigint) > this.cfg.maxFeePerByte) fail("CHAIN_FEE_REFUSED", "fee-per-byte above the configured cap");

    const b = await this.get(`/v2/blocks/${round}`);
    const blk = b.block;
    if (!blk || typeof blk !== "object") fail("CHAIN_MALFORMED", "block missing");
    checkGenesis(blk.gh, blk.gen, "/v2/blocks");
    if (asUint(blk.rnd) !== round) fail("CHAIN_MALFORMED", "block round differs from last-round");
    const ts = asUint(blk.ts);
    if (ts === null || ts < 1n || ts > BigInt(Number.MAX_SAFE_INTEGER)) fail("CHAIN_MALFORMED", "block timestamp missing");
    const timeSec = Number(ts);
    const now = this.now();
    if (timeSec < now - this.cfg.maxAnchorAgeSec) fail("CHAIN_ANCHOR_STALE", "anchor block is stale (node lagging or stalled)");
    // a future anchor is rejected again by buildPaymentGroup (ANCHOR_SKEW_SEC)
    return {
      genesisHashB64: TESTNET_GENESIS_HASH_B64,
      genesisId: TESTNET_GENESIS_ID,
      anchor: { round: round as bigint, timeSec },
      minFee: minFee as bigint,
      feePerByte: feePerByte as bigint,
    };
  }
}

/** Round-based validity window from a chain view: [anchor.round, anchor.round + lifetime]. */
export function validityWindow(view: ChainView, lifetimeRounds: bigint): { firstValid: bigint; lastValid: bigint } {
  if (lifetimeRounds < 1n || lifetimeRounds > MAX_TXN_LIFETIME_ROUNDS) throw new Error("lifetime out of range");
  return { firstValid: view.anchor.round, lastValid: view.anchor.round + lifetimeRounds };
}
