// USDC (ASA 10458941) account readiness and opt-in transaction builder (Task 005.7, component 4).
//
// Readiness (read-only, algod GET /v2/accounts/{address}, after the TestNet identity check of the
// AlgodChainParamsSource): the account exists (amount > 0), its ALGO balance covers its min-balance
// plus a fee reserve, it is opted in to the USDC ASA (holding present, not frozen), and its USDC
// balance covers the amount needed. Any HTTP doubt → "unknown" (never "ready").
//
// Opt-in: buildUsdcOptIn() only BUILDS the unsigned 0-amount axfer to self for ASA 10458941 with a
// round-based window from a verified TestNet ChainView; validateUsdcOptIn() decodes bytes and checks
// every field. PR #10: these two are NOT on any signing path any more (kept as a standalone
// reference check). The executed opt-in is an `asset_optin` intent built by buildOptInPlan() and
// validated by validateOptInPlan() (algorand.ts) inside GuardedSigner; see live/optin-run.ts.
// Nothing here signs or submits.
import { Address } from "@algorandfoundation/algokit-utils/common";
import { decodeTransaction, encodeTransactionRaw, Transaction, TransactionType } from "@algorandfoundation/algokit-utils/transact";
import { isValidAlgorandAddress } from "../../config.ts";
import type { ChainView } from "../algorand.ts";
import { MAX_FEE_PER_TXN, MAX_TXN_LIFETIME_ROUNDS } from "../algorand.ts";
import { MAINNET_GENESIS_HASH_B64, TESTNET_GENESIS_HASH_B64, TESTNET_GENESIS_ID } from "../keystore.ts";
import type { AlgodChainParamsSource } from "./algod-params.ts";
import { asUint, checkBaseUrl, checkTimeout, defaultFetch, type FetchLike, requestJson } from "./http.ts";

export const TESTNET_USDC_ASA = 10458941n;
export const OPTIN_NOTE = "payg-usdc-optin-v1";

export class OptInError extends Error {
  override readonly name = "OptInError";
}

export function checkAddress(a: unknown, what = "address"): string {
  let ok = false;
  try {
    ok = typeof a === "string" && isValidAlgorandAddress(a) && Address.fromString(a).toString() === a;
  } catch {
    ok = false;
  }
  if (!ok) throw new OptInError(`${what} is invalid or fails its checksum`);
  return a as string;
}

export function buildUsdcOptIn(address: string, view: ChainView, lifetimeRounds = 100n): { unsignedTxnB64: string; txId: string } {
  checkAddress(address);
  if (view.genesisHashB64 !== TESTNET_GENESIS_HASH_B64 || view.genesisId !== TESTNET_GENESIS_ID)
    throw new OptInError("chain view is not TestNet");
  if (lifetimeRounds < 1n || lifetimeRounds > MAX_TXN_LIFETIME_ROUNDS) throw new OptInError("lifetime out of range");
  if (view.minFee < 1000n || view.minFee > MAX_FEE_PER_TXN) throw new OptInError("fee out of range");
  const a = Address.fromString(address);
  const txn = new Transaction({
    type: TransactionType.AssetTransfer,
    sender: a,
    fee: view.minFee,
    firstValid: view.anchor.round,
    lastValid: view.anchor.round + lifetimeRounds,
    genesisHash: new Uint8Array(Buffer.from(TESTNET_GENESIS_HASH_B64, "base64")),
    genesisId: TESTNET_GENESIS_ID,
    note: new TextEncoder().encode(OPTIN_NOTE),
    assetTransfer: { assetId: TESTNET_USDC_ASA, receiver: a, amount: 0n },
  });
  const unsignedTxnB64 = Buffer.from(encodeTransactionRaw(txn)).toString("base64");
  validateUsdcOptIn(unsignedTxnB64, address);
  return { unsignedTxnB64, txId: txn.txId() };
}

/** Byte-level validation of an unsigned opt-in transaction for `address`. Throws OptInError. */
export function validateUsdcOptIn(unsignedTxnB64: string, address: string): { txId: string; firstValid: bigint; lastValid: bigint } {
  checkAddress(address);
  let raw: Uint8Array;
  let t: Transaction;
  try {
    raw = new Uint8Array(Buffer.from(unsignedTxnB64, "base64"));
    if (raw.length === 0 || Buffer.from(raw).toString("base64") !== unsignedTxnB64) throw new Error("x");
    t = decodeTransaction(raw);
  } catch {
    throw new OptInError("transaction is not decodable");
  }
  if (Buffer.from(encodeTransactionRaw(t)).toString("base64") !== unsignedTxnB64)
    throw new OptInError("transaction is not canonically encoded");
  const gh = t.genesisHash ? Buffer.from(t.genesisHash).toString("base64") : "";
  if (gh === MAINNET_GENESIS_HASH_B64) throw new OptInError("MainNet is refused");
  if (gh !== TESTNET_GENESIS_HASH_B64 || t.genesisId !== TESTNET_GENESIS_ID)
    throw new OptInError("transaction is not for Algorand TestNet");
  const at = t.assetTransfer;
  if (t.type !== TransactionType.AssetTransfer || !at) throw new OptInError("not an asset transfer");
  if (t.sender.toString() !== address) throw new OptInError("sender is not the account");
  if (at.receiver.toString() !== address) throw new OptInError("receiver is not the sender");
  if (at.amount !== 0n) throw new OptInError("opt-in amount must be 0");
  if (at.assetId !== TESTNET_USDC_ASA) throw new OptInError("asset is not TestNet USDC (10458941)");
  if (at.closeRemainderTo || at.assetSender || t.rekeyTo) throw new OptInError("close/clawback/rekey fields are refused");
  if (t.lease?.some((x) => x !== 0)) throw new OptInError("lease is not expected");
  if (t.group?.some((x) => x !== 0)) throw new OptInError("group is not expected");
  const fee = t.fee ?? 0n;
  if (fee < 1000n || fee > MAX_FEE_PER_TXN) throw new OptInError("fee out of range");
  if (t.lastValid < t.firstValid || t.lastValid - t.firstValid > MAX_TXN_LIFETIME_ROUNDS)
    throw new OptInError("validity window out of range");
  return { txId: t.txId(), firstValid: t.firstValid, lastValid: t.lastValid };
}

export type Readiness =
  | { status: "ready"; algo: bigint; minBalance: bigint; usdc: bigint }
  | { status: "not_ready"; reasons: string[] }
  | { status: "unknown"; reason: string };

export interface ReadinessConfig {
  algodUrl: string;
  timeoutMs: number;
  params: AlgodChainParamsSource;
  /** µALGO the account must hold above its min-balance (fees for opt-in etc.). */
  feeReserve: bigint;
  fetchImpl?: FetchLike;
}

export class UsdcAccountReadiness {
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;
  constructor(private readonly cfg: ReadinessConfig) {
    this.url = checkBaseUrl(cfg.algodUrl, "algod");
    this.timeoutMs = checkTimeout(cfg.timeoutMs, "algod");
    if (typeof cfg.feeReserve !== "bigint" || cfg.feeReserve < 0n) throw new Error("feeReserve is required");
    this.fetchImpl = cfg.fetchImpl ?? defaultFetch;
  }

  async check(address: string, usdcNeeded: bigint): Promise<Readiness> {
    checkAddress(address);
    if (usdcNeeded < 0n) throw new OptInError("usdcNeeded must be ≥ 0");
    try {
      await this.cfg.params.verifyNetwork();
    } catch (e) {
      return { status: "unknown", reason: `network:${(e as { code?: string }).code ?? "error"}` };
    }
    let r: Awaited<ReturnType<typeof requestJson>>;
    try {
      r = await requestJson(this.fetchImpl, `${this.url}/v2/accounts/${address}`, this.timeoutMs);
    } catch {
      return { status: "unknown", reason: "account_lookup_failed" };
    }
    const b = r.body as any;
    if (r.status !== 200 || !b || typeof b !== "object") return { status: "unknown", reason: `account_http_${r.status}` };
    if (b.address !== address) return { status: "unknown", reason: "account_address_mismatch" };
    const algo = asUint(b.amount);
    const minBalance = asUint(b["min-balance"]);
    if (algo === null || minBalance === null) return { status: "unknown", reason: "account_malformed" };
    const reasons: string[] = [];
    if (algo === 0n) reasons.push("account_not_funded");
    else if (algo < minBalance + this.cfg.feeReserve) reasons.push("algo_below_min_balance_plus_reserve");
    const assets = b.assets ?? [];
    if (!Array.isArray(assets)) return { status: "unknown", reason: "account_assets_malformed" };
    const h = assets.filter((x: any) => asUint(x?.["asset-id"]) === TESTNET_USDC_ASA);
    if (h.length > 1) return { status: "unknown", reason: "account_assets_duplicate" };
    let usdc = 0n;
    if (h.length === 0) reasons.push("not_opted_in_usdc");
    else {
      const amt = asUint(h[0].amount);
      if (amt === null) return { status: "unknown", reason: "usdc_amount_malformed" };
      usdc = amt;
      if (h[0]["is-frozen"] === true) reasons.push("usdc_frozen");
      if (usdc < usdcNeeded) reasons.push("usdc_below_needed");
    }
    return reasons.length ? { status: "not_ready", reasons } : { status: "ready", algo, minBalance, usdc };
  }
}
