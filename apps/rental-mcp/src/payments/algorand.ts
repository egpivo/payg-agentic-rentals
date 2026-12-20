// Algorand transaction construction and byte-level validation (Task 005.4).
//
// Builds the exact unsigned group the x402 "exact" AVM scheme uses (as in @x402/avm's client and
// Phase 0): [fee-payer pay txn (facilitator, 0 ALGO, pays the whole group fee), payer's USDC axfer
// (fee 0)] with a group id; or a single axfer when no fee payer is offered.
//
// validatePaymentGroup() never trusts caller metadata: it DECODES the bytes with the pinned
// Algorand SDK (@algorandfoundation/algokit-utils/transact), requires canonical re-encoding to be
// byte-identical (no smuggled/unknown fields), and checks every field against the intent. It runs
// when the plan is built AND again inside GuardedSigner immediately before the backend signs.
//
// Validity window: a txn signed for an intent must not be valid after intent.expiresAt. Rounds are
// not seconds, so lastValid is bounded from a chain anchor (a round and that round's timestamp):
//   lastValid ≤ anchorRound + floor((intent.expiresAt − anchorTimeSec) / MAX_ROUND_SEC)
// With every round taking at most MAX_ROUND_SEC, round lastValid is produced no later than
// intent.expiresAt. A network stall longer than that bound is the residual risk (documented).
//
// Integer-only: amounts, fees and rounds are bigint end to end; no floating point.
import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { Address } from "@algorandfoundation/algokit-utils/common";
import {
  decodeSignedTransaction,
  decodeTransaction,
  encodeTransactionRaw,
  groupTransactions,
  Transaction,
  TransactionType,
} from "@algorandfoundation/algokit-utils/transact";
import { isValidAlgorandAddress } from "../config.ts";
import { canonicalJson, sha256Hex } from "./canonical.ts";
import { intentHash, OPTIN_PURPOSE, type PaymentIntent } from "./intent.ts";

/** Networks this code will build for. Only TestNet; MainNet is intentionally absent. */
export const NETWORKS: Readonly<Record<string, { genesisHashB64: string; genesisId: string; usdcAsaId: bigint }>> = {
  "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe": {
    genesisHashB64: "SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=",
    genesisId: "testnet-v1.0",
    usdcAsaId: 10458941n,
  },
};

export const U64_MAX = 18_446_744_073_709_551_615n;
/** Protocol maximum lifetime of a transaction (lastValid − firstValid). */
export const MAX_TXN_LIFETIME_ROUNDS = 1000n;
/** Conservative upper bound on one round's duration (TestNet ≈ 2.8 s). */
export const MAX_ROUND_SEC = 5;
/** Allowed clock skew between the anchor's block timestamp and local time. */
export const ANCHOR_SKEW_SEC = 30;
/** The payer pays no ALGO fee by default: only fee-payer-sponsored groups pass. */
export const DEFAULT_MAX_PAYER_FEE = 0n;
/** Mirrors the facilitator's cap: 5000 µALGO per transaction in the group. */
export const MAX_FEE_PER_TXN = 5000n;
/** Fixed, non-sensitive notes (no ids, no timestamps). */
export const PAYMENT_NOTE = "payg-x402-payment-v1";
export const FEE_PAYER_NOTE = "payg-x402-fee-payer-v1";

/** 32-byte lease bound to the intent: on chain, one confirmed txn per (payer, lease) while valid. */
export const leaseFor = (i: PaymentIntent) => new Uint8Array(Buffer.from(sha256Hex(`payg/lease/v1\n${intentHash(i)}`), "hex"));

/** A round and the timestamp of that round's block, from the chain (algod). Trusted input. */
export interface ChainAnchor {
  round: bigint;
  timeSec: number;
}
export interface ChainView {
  genesisHashB64: string;
  genesisId: string;
  anchor: ChainAnchor;
  minFee: bigint;
  feePerByte: bigint;
}
/** Source of chain parameters (production: algod; tests: a mock). */
export interface ChainParamsSource {
  view(): Promise<ChainView>;
}

export interface TxnLimits {
  maxPayerFee: bigint;
}
export const DEFAULT_LIMITS: TxnLimits = { maxPayerFee: DEFAULT_MAX_PAYER_FEE };

/** The unsigned group the payer is asked to authorize and sign, plus what it was derived from. */
export interface PaymentPlan {
  /** base64 of each raw unsigned transaction, in group order */
  groupB64: string[];
  paymentIndex: number;
  /** txId of the payment (axfer) transaction, computed from its bytes */
  txId: string;
  groupIdB64: string | null;
  firstValid: string;
  lastValid: string;
  anchor: { round: string; timeSec: number };
}

/** Hash of everything the authorization covers about the transaction (bytes + anchor). */
export const planHash = (p: PaymentPlan) =>
  sha256Hex(canonicalJson({ groupB64: p.groupB64, paymentIndex: p.paymentIndex, anchor: p.anchor }));

export type TxnErrorCode =
  | "TXN_MALFORMED"
  | "TXN_NONCANONICAL"
  | "TXN_UNSUPPORTED_NETWORK"
  | "TXN_WRONG_NETWORK"
  | "TXN_WRONG_TYPE"
  | "TXN_WRONG_SENDER"
  | "TXN_WRONG_RECEIVER"
  | "TXN_WRONG_ASSET"
  | "TXN_WRONG_AMOUNT"
  | "TXN_AMOUNT_OUT_OF_RANGE"
  | "TXN_FORBIDDEN_FIELD"
  | "TXN_FEE_TOO_HIGH"
  | "TXN_VALIDITY_INVALID"
  | "TXN_WINDOW_TOO_SHORT"
  | "TXN_LAST_VALID_AFTER_EXPIRY"
  | "TXN_INTENT_EXPIRED"
  | "TXN_ANCHOR_INVALID"
  | "TXN_BINDING_MISMATCH"
  | "TXN_GROUP_INVALID"
  | "TXN_FEE_PAYER_INVALID"
  | "TXN_TXID_MISMATCH"
  | "TXN_SIGNATURE_INVALID"
  | "TXN_ADDRESS_INVALID";

export class TxnError extends Error {
  constructor(
    readonly code: TxnErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const network = (i: PaymentIntent) => {
  const n = NETWORKS[i.network];
  if (!n) throw new TxnError("TXN_UNSUPPORTED_NETWORK", "no transaction support for this network");
  return n;
};
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const eqBytes = (a: Uint8Array | undefined, b: Uint8Array | undefined) =>
  a !== undefined && b !== undefined && a.length === b.length && Buffer.from(a).equals(Buffer.from(b));
const addr = (s: string) => Address.fromString(s);
const amountOf = (i: PaymentIntent) => {
  const v = BigInt(i.amount); // canonical integer string (schema-validated); never via Number
  if (v < 1n || v > U64_MAX) throw new TxnError("TXN_AMOUNT_OUT_OF_RANGE", "amount does not fit an Algorand uint64");
  return v;
};

/**
 * Gate A2 closeout: every address in the intent (payer, recipient, fee payer) must be a canonical
 * 58-char Algorand address whose SHA-512/256 checksum verifies, checked explicitly here (not only
 * via the SDK's decoder) before a plan is built, authorized or signed.
 */
export function checkIntentAddresses(i: PaymentIntent): void {
  for (const [what, a] of [
    ["payer", i.payer],
    ["recipient", i.recipient],
    ["fee payer", i.feePayer],
  ] as const) {
    if (what === "fee payer" && a === undefined) continue;
    let canonical = false;
    try {
      // the SDK re-encoding must reproduce the string exactly (refuses non-zero padding bits)
      canonical = typeof a === "string" && isValidAlgorandAddress(a) && Address.fromString(a).toString() === a;
    } catch {
      canonical = false;
    }
    if (!canonical) throw new TxnError("TXN_ADDRESS_INVALID", `${what} address is invalid or fails its checksum`);
  }
}

/** A payment builder/validator never accepts an opt-in intent (and vice versa). */
function requirePayment(i: PaymentIntent) {
  if (i.purpose !== "rental_activation") throw new TxnError("TXN_WRONG_TYPE", "intent is not a payment");
}

/** Highest lastValid round allowed for this intent given the anchor. */
export function maxLastValid(i: PaymentIntent, anchor: ChainAnchor): bigint {
  const seconds = i.expiresAt - anchor.timeSec;
  if (seconds <= 0) return anchor.round - 1n; // nothing is allowed
  return anchor.round + BigInt(Math.floor(seconds / MAX_ROUND_SEC));
}

function checkAnchor(view: { anchor: ChainAnchor }, nowSec: number) {
  const a = view.anchor;
  if (typeof a.round !== "bigint" || a.round < 1n || !Number.isSafeInteger(a.timeSec) || a.timeSec <= 0) {
    throw new TxnError("TXN_ANCHOR_INVALID", "chain anchor is malformed");
  }
  if (a.timeSec > nowSec + ANCHOR_SKEW_SEC) throw new TxnError("TXN_ANCHOR_INVALID", "chain anchor is in the future");
}

/**
 * Build the unsigned payment group for an intent. Deterministic for (intent, view): the same
 * inputs always give the same bytes and txId. Validates its own output before returning it.
 */
export function buildPaymentGroup(i: PaymentIntent, view: ChainView, nowSec: number, limits: TxnLimits = DEFAULT_LIMITS): PaymentPlan {
  requirePayment(i);
  checkIntentAddresses(i);
  const net = network(i);
  if (view.genesisHashB64 !== net.genesisHashB64 || view.genesisId !== net.genesisId) {
    throw new TxnError("TXN_WRONG_NETWORK", "chain view is for another network");
  }
  if (BigInt(i.asset.asaId) !== net.usdcAsaId) throw new TxnError("TXN_WRONG_ASSET", "only the network's USDC ASA is supported");
  checkAnchor(view, nowSec);
  if (!(nowSec < i.expiresAt)) throw new TxnError("TXN_INTENT_EXPIRED", "intent has expired");
  const firstValid = view.anchor.round;
  let lastValid = maxLastValid(i, view.anchor);
  if (lastValid > firstValid + MAX_TXN_LIFETIME_ROUNDS) lastValid = firstValid + MAX_TXN_LIFETIME_ROUNDS;
  if (lastValid < firstValid) throw new TxnError("TXN_WINDOW_TOO_SHORT", "intent expires before a transaction could be valid");

  const common = {
    firstValid,
    lastValid,
    genesisHash: new Uint8Array(Buffer.from(net.genesisHashB64, "base64")),
    genesisId: net.genesisId,
  };
  const payment = new Transaction({
    ...common,
    type: TransactionType.AssetTransfer,
    sender: addr(i.payer),
    fee: 0n,
    note: new TextEncoder().encode(PAYMENT_NOTE),
    lease: leaseFor(i),
    assetTransfer: { assetId: net.usdcAsaId, amount: amountOf(i), receiver: addr(i.recipient) },
  });

  let txns: Transaction[];
  let paymentIndex: number;
  if (i.feePayer) {
    const draftFeePayer = new Transaction({
      ...common,
      type: TransactionType.Payment,
      sender: addr(i.feePayer),
      fee: 0n,
      note: new TextEncoder().encode(FEE_PAYER_NOTE),
      payment: { receiver: addr(i.feePayer), amount: 0n },
    });
    // fee = Σ max(feePerByte × size, minFee), like the x402 client; integer arithmetic only
    let groupFee = 0n;
    for (const t of [draftFeePayer, payment]) {
      const size = BigInt(encodeTransactionRaw(t).length);
      const f = view.feePerByte * size;
      groupFee += f > view.minFee ? f : view.minFee;
    }
    const feePayer = new Transaction({ ...draftFeePayer, fee: groupFee, group: undefined });
    txns = groupTransactions([feePayer, payment]);
    paymentIndex = 1;
  } else {
    const f = view.feePerByte * BigInt(encodeTransactionRaw(payment).length);
    txns = [new Transaction({ ...payment, fee: f > view.minFee ? f : view.minFee })];
    paymentIndex = 0;
  }
  const plan: PaymentPlan = {
    groupB64: txns.map((t) => b64(encodeTransactionRaw(t))),
    paymentIndex,
    txId: txns[paymentIndex].txId(),
    groupIdB64: txns[paymentIndex].group ? b64(txns[paymentIndex].group as Uint8Array) : null,
    firstValid: firstValid.toString(),
    lastValid: lastValid.toString(),
    anchor: { round: view.anchor.round.toString(), timeSec: view.anchor.timeSec },
  };
  validatePaymentGroup(plan, i, nowSec, limits);
  return plan;
}

/** Decode one unsigned transaction; the canonical re-encoding must equal the input bytes. */
function decodeExact(b64s: string, what: string): Transaction {
  let raw: Uint8Array;
  let t: Transaction;
  try {
    raw = new Uint8Array(Buffer.from(b64s, "base64"));
    if (raw.length === 0 || b64(raw) !== b64s) throw new Error("not canonical base64");
    t = decodeTransaction(raw);
  } catch {
    throw new TxnError("TXN_MALFORMED", `${what} is not a decodable transaction`);
  }
  if (!eqBytes(encodeTransactionRaw(t), raw)) throw new TxnError("TXN_NONCANONICAL", `${what} is not canonically encoded`);
  return t;
}

function checkCommon(t: Transaction, i: PaymentIntent, what: string) {
  const net = network(i);
  if (!eqBytes(t.genesisHash, new Uint8Array(Buffer.from(net.genesisHashB64, "base64"))) || t.genesisId !== net.genesisId) {
    throw new TxnError("TXN_WRONG_NETWORK", `${what} is for another network`);
  }
  if (t.rekeyTo) throw new TxnError("TXN_FORBIDDEN_FIELD", `${what} must not rekey`);
}

/**
 * Validate a plan by decoding its bytes. Returns the facts derived FROM THE BYTES (never from
 * the plan's own metadata, which is only compared against them).
 */
export function validatePaymentGroup(
  plan: PaymentPlan,
  i: PaymentIntent,
  nowSec: number,
  limits: TxnLimits = DEFAULT_LIMITS,
): { txId: string; firstValid: bigint; lastValid: bigint; groupIdB64: string | null } {
  requirePayment(i);
  checkIntentAddresses(i);
  if (!(nowSec < i.expiresAt)) throw new TxnError("TXN_INTENT_EXPIRED", "intent has expired");
  let anchor: ChainAnchor;
  try {
    anchor = { round: BigInt(plan.anchor.round), timeSec: plan.anchor.timeSec };
  } catch {
    throw new TxnError("TXN_ANCHOR_INVALID", "plan anchor is malformed");
  }
  checkAnchor({ anchor }, nowSec);
  const expectSize = i.feePayer ? 2 : 1;
  if (!Array.isArray(plan.groupB64) || plan.groupB64.length !== expectSize || plan.paymentIndex !== expectSize - 1) {
    throw new TxnError("TXN_GROUP_INVALID", "unexpected group shape");
  }
  const txns = plan.groupB64.map((g, k) => decodeExact(g, k === plan.paymentIndex ? "payment transaction" : "fee payer transaction"));
  const p = txns[plan.paymentIndex];

  // ---- the payment (axfer) itself
  if (p.type !== TransactionType.AssetTransfer || !p.assetTransfer)
    throw new TxnError("TXN_WRONG_TYPE", "payment is not an asset transfer");
  checkCommon(p, i, "payment transaction");
  const at = p.assetTransfer;
  if (p.sender.toString() !== i.payer) throw new TxnError("TXN_WRONG_SENDER", "payment sender is not the payer");
  if (at.receiver.toString() !== i.recipient) throw new TxnError("TXN_WRONG_RECEIVER", "payment receiver is not the recipient");
  if (at.assetId !== BigInt(i.asset.asaId) || at.assetId !== network(i).usdcAsaId) {
    throw new TxnError("TXN_WRONG_ASSET", "payment asset is not the intent's USDC ASA");
  }
  if (at.amount !== amountOf(i)) throw new TxnError("TXN_WRONG_AMOUNT", "payment amount differs from the intent");
  if (at.assetSender) throw new TxnError("TXN_FORBIDDEN_FIELD", "clawback (assetSender) is not allowed");
  if (at.closeRemainderTo) throw new TxnError("TXN_FORBIDDEN_FIELD", "asset close-out is not allowed");
  const fee = p.fee ?? 0n;
  const maxFee = i.feePayer ? 0n : limits.maxPayerFee;
  if (fee > maxFee) throw new TxnError("TXN_FEE_TOO_HIGH", "payer fee exceeds the ceiling");
  if (!eqBytes(p.lease, leaseFor(i))) throw new TxnError("TXN_BINDING_MISMATCH", "lease is not bound to this intent");
  if (new TextDecoder().decode(p.note ?? new Uint8Array()) !== PAYMENT_NOTE) {
    throw new TxnError("TXN_BINDING_MISMATCH", "payment note is not the fixed note");
  }

  // ---- validity window (rounds) against the intent expiry
  const fv = p.firstValid;
  const lv = p.lastValid;
  if (fv < 1n || lv < fv || lv - fv > MAX_TXN_LIFETIME_ROUNDS) throw new TxnError("TXN_VALIDITY_INVALID", "invalid validity range");
  if (fv > anchor.round + 1n) throw new TxnError("TXN_VALIDITY_INVALID", "firstValid is ahead of the chain anchor");
  if (lv > maxLastValid(i, anchor))
    throw new TxnError("TXN_LAST_VALID_AFTER_EXPIRY", "lastValid could be reached after the intent expires");
  if (plan.firstValid !== fv.toString() || plan.lastValid !== lv.toString()) {
    throw new TxnError("TXN_VALIDITY_INVALID", "plan metadata does not match the bytes");
  }

  // ---- group
  if (i.feePayer) {
    const f = txns[0];
    checkCommon(f, i, "fee payer transaction");
    if (f.type !== TransactionType.Payment || !f.payment) throw new TxnError("TXN_FEE_PAYER_INVALID", "fee payer txn is not a payment");
    if (f.sender.toString() !== i.feePayer || f.payment.receiver.toString() !== i.feePayer || f.payment.amount !== 0n) {
      throw new TxnError("TXN_FEE_PAYER_INVALID", "fee payer txn must be a 0-ALGO self-payment by the fee payer");
    }
    if (f.payment.closeRemainderTo || f.lease) throw new TxnError("TXN_FEE_PAYER_INVALID", "fee payer txn has forbidden fields");
    if (f.sender.toString() === i.payer) throw new TxnError("TXN_FEE_PAYER_INVALID", "the payer cannot be the fee payer");
    if ((f.fee ?? 0n) > MAX_FEE_PER_TXN * 2n) throw new TxnError("TXN_FEE_TOO_HIGH", "group fee exceeds the cap");
    if (f.firstValid !== fv || f.lastValid !== lv) throw new TxnError("TXN_GROUP_INVALID", "group members have different validity");
    const regrouped = groupTransactions(txns.map((t) => new Transaction({ ...t, group: undefined })));
    const gid = regrouped[0].group as Uint8Array;
    if (!txns.every((t) => eqBytes(t.group, gid))) throw new TxnError("TXN_GROUP_INVALID", "group id does not match the group");
  } else if (p.group) {
    throw new TxnError("TXN_GROUP_INVALID", "a single payment must not carry a group id");
  }

  const txId = p.txId();
  if (plan.txId !== txId) throw new TxnError("TXN_TXID_MISMATCH", "plan txId does not match the payment bytes");
  const groupIdB64 = p.group ? b64(p.group) : null;
  if (plan.groupIdB64 !== groupIdB64) throw new TxnError("TXN_GROUP_INVALID", "plan group id does not match the bytes");
  return { txId, firstValid: fv, lastValid: lv, groupIdB64 };
}

/**
 * Check a signed payment returned by a backend: it must decode as a signed transaction whose
 * inner transaction is BYTE-IDENTICAL to the authorized unsigned payment, carry a plain 64-byte
 * signature (no multisig / logicsig / rekeyed authorizer), and have the authorized txId.
 * (The signature itself is not verified here: mock signers produce no real signature.)
 */
export function checkSignedPayment(plan: PaymentPlan, signedTxnB64: string, claimedTxId: string): { txId: string } {
  let s: ReturnType<typeof decodeSignedTransaction>;
  try {
    const raw = new Uint8Array(Buffer.from(signedTxnB64, "base64"));
    if (raw.length === 0 || b64(raw) !== signedTxnB64) throw new Error("not canonical base64");
    s = decodeSignedTransaction(raw);
  } catch {
    throw new TxnError("TXN_MALFORMED", "signed payment is not decodable");
  }
  if (!s.txn || s.txn.type === "unknown" || !s.txn.type) throw new TxnError("TXN_MALFORMED", "signed payment carries no transaction");
  if (b64(encodeTransactionRaw(s.txn)) !== plan.groupB64[plan.paymentIndex]) {
    throw new TxnError("TXN_BINDING_MISMATCH", "signed transaction differs from the authorized bytes");
  }
  if (s.sig?.length !== 64 || s.msig || s.lsig || s.authAddress) {
    throw new TxnError("TXN_SIGNATURE_INVALID", "unexpected signature form");
  }
  // Task 005.4.1 (A2): the signature must be a valid Ed25519 signature by the authorized payer
  // over Algorand's signing message "TX" ‖ raw unsigned bytes. The bytes equal the authorized
  // bytes (checked above), whose sender was validated to be intent.payer, so the sender's public
  // key IS the authorized identity. Only single-sig without rekey is supported (msig/lsig/auth
  // address are refused above).
  if (!verifyAlgorandSignature(s.txn, s.sig)) {
    throw new TxnError("TXN_SIGNATURE_INVALID", "signature does not verify for the authorized payer");
  }
  const txId = s.txn.txId();
  if (txId !== plan.txId || claimedTxId !== plan.txId)
    throw new TxnError("TXN_TXID_MISMATCH", "signed txId differs from the authorized txId");
  return { txId };
}

const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const TX_TAG = Buffer.from("TX");

/** Algorand's bytes-to-sign for a transaction: "TX" ‖ msgpack(txn). */
export const algorandSigningMessage = (t: Transaction) => Buffer.concat([TX_TAG, encodeTransactionRaw(t)]);

/** Ed25519 verification against the transaction sender's public key (no rekey support). */
export function verifyAlgorandSignature(t: Transaction, sig: Uint8Array): boolean {
  try {
    const pub = t.sender.publicKey;
    if (pub.length !== 32 || sig.length !== 64) return false;
    const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(pub)]), format: "der", type: "spki" });
    return cryptoVerify(null, algorandSigningMessage(t), key, Buffer.from(sig));
  } catch {
    return false;
  }
}

/** The x402 paymentGroup for submission: unsigned fee payer txn(s) + the signed payment. */
export const submissionGroup = (plan: PaymentPlan, signedTxnB64: string) =>
  plan.groupB64.map((g, k) => (k === plan.paymentIndex ? signedTxnB64 : g));

// ---------------------------------------------------------------- asset opt-in (PR #10)
//
// An `asset_optin` intent is signed through exactly the same coordinator → GuardedSigner path as
// a payment. Its plan is ONE unsigned axfer and validateOptInPlan() requires, from the BYTES:
//   type axfer; TestNet genesis hash + id (MainNet / any other network refused); sender ==
//   receiver == intent.payer == intent.recipient; assetId == intent asaId == the network's USDC
//   (10458941 on TestNet); amount exactly 0; no closeRemainderTo / assetSender / rekeyTo; no group;
//   fee ≤ the policy's assetOptIn.maxFee (and ≤ MAX_FEE_PER_TXN); lease bound to the intent hash;
//   fixed note; firstValid/lastValid inside the intent expiry bound (same rule as payments); txId
//   equal to the plan txId (which the coordinator journals with the authorization).

export const OPTIN_TXN_NOTE = "payg-asset-optin-v1";
const MAINNET_GENESIS_HASH = "wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=";

function requireOptIn(i: PaymentIntent) {
  if (i.purpose !== OPTIN_PURPOSE) throw new TxnError("TXN_WRONG_TYPE", "intent is not an asset opt-in");
  if (i.amount !== "0") throw new TxnError("TXN_WRONG_AMOUNT", "opt-in amount must be 0");
  if (i.recipient !== i.payer) throw new TxnError("TXN_WRONG_RECEIVER", "opt-in receiver must be the account");
  if (i.feePayer !== undefined) throw new TxnError("TXN_FEE_PAYER_INVALID", "opt-in has no fee payer");
}

function optInFeeCap(maxFee: bigint) {
  if (typeof maxFee !== "bigint" || maxFee < 0n) throw new TxnError("TXN_FEE_TOO_HIGH", "no opt-in fee ceiling");
  return maxFee < MAX_FEE_PER_TXN ? maxFee : MAX_FEE_PER_TXN;
}

/** Build the unsigned opt-in transaction for an `asset_optin` intent. Validates its own output. */
export function buildOptInPlan(i: PaymentIntent, view: ChainView, nowSec: number, maxFee: bigint): PaymentPlan {
  requireOptIn(i);
  checkIntentAddresses(i);
  if (view.genesisHashB64 === MAINNET_GENESIS_HASH) throw new TxnError("TXN_WRONG_NETWORK", "MainNet is refused");
  const net = network(i);
  if (view.genesisHashB64 !== net.genesisHashB64 || view.genesisId !== net.genesisId) {
    throw new TxnError("TXN_WRONG_NETWORK", "chain view is for another network");
  }
  if (BigInt(i.asset.asaId) !== net.usdcAsaId) throw new TxnError("TXN_WRONG_ASSET", "only the network's USDC ASA can be opted in");
  checkAnchor(view, nowSec);
  if (!(nowSec < i.expiresAt)) throw new TxnError("TXN_INTENT_EXPIRED", "intent has expired");
  const firstValid = view.anchor.round;
  let lastValid = maxLastValid(i, view.anchor);
  if (lastValid > firstValid + MAX_TXN_LIFETIME_ROUNDS) lastValid = firstValid + MAX_TXN_LIFETIME_ROUNDS;
  if (lastValid < firstValid) throw new TxnError("TXN_WINDOW_TOO_SHORT", "intent expires before a transaction could be valid");
  const draft = new Transaction({
    type: TransactionType.AssetTransfer,
    sender: addr(i.payer),
    fee: 0n,
    firstValid,
    lastValid,
    genesisHash: new Uint8Array(Buffer.from(net.genesisHashB64, "base64")),
    genesisId: net.genesisId,
    note: new TextEncoder().encode(OPTIN_TXN_NOTE),
    lease: leaseFor(i),
    assetTransfer: { assetId: net.usdcAsaId, amount: 0n, receiver: addr(i.payer) },
  });
  const f = view.feePerByte * BigInt(encodeTransactionRaw(draft).length);
  const fee = f > view.minFee ? f : view.minFee;
  if (fee > optInFeeCap(maxFee)) throw new TxnError("TXN_FEE_TOO_HIGH", "opt-in fee exceeds the policy ceiling");
  const t = new Transaction({ ...draft, fee });
  const plan: PaymentPlan = {
    groupB64: [b64(encodeTransactionRaw(t))],
    paymentIndex: 0,
    txId: t.txId(),
    groupIdB64: null,
    firstValid: firstValid.toString(),
    lastValid: lastValid.toString(),
    anchor: { round: view.anchor.round.toString(), timeSec: view.anchor.timeSec },
  };
  validateOptInPlan(plan, i, nowSec, maxFee);
  return plan;
}

/** Byte-level validation of an opt-in plan (see the rules above). Throws TxnError. */
export function validateOptInPlan(
  plan: PaymentPlan,
  i: PaymentIntent,
  nowSec: number,
  maxFee: bigint,
): { txId: string; firstValid: bigint; lastValid: bigint } {
  requireOptIn(i);
  checkIntentAddresses(i);
  if (!(nowSec < i.expiresAt)) throw new TxnError("TXN_INTENT_EXPIRED", "intent has expired");
  let anchor: ChainAnchor;
  try {
    anchor = { round: BigInt(plan.anchor.round), timeSec: plan.anchor.timeSec };
  } catch {
    throw new TxnError("TXN_ANCHOR_INVALID", "plan anchor is malformed");
  }
  checkAnchor({ anchor }, nowSec);
  if (!Array.isArray(plan.groupB64) || plan.groupB64.length !== 1 || plan.paymentIndex !== 0 || plan.groupIdB64 !== null) {
    throw new TxnError("TXN_GROUP_INVALID", "an opt-in is exactly one ungrouped transaction");
  }
  const t = decodeExact(plan.groupB64[0], "opt-in transaction");
  if (t.type !== TransactionType.AssetTransfer || !t.assetTransfer) throw new TxnError("TXN_WRONG_TYPE", "opt-in is not an asset transfer");
  if (t.genesisHash && b64(t.genesisHash) === MAINNET_GENESIS_HASH) throw new TxnError("TXN_WRONG_NETWORK", "MainNet is refused");
  checkCommon(t, i, "opt-in transaction"); // genesis hash + id of the intent's (TestNet) network; no rekeyTo
  const at = t.assetTransfer;
  if (t.sender.toString() !== i.payer) throw new TxnError("TXN_WRONG_SENDER", "opt-in sender is not the account");
  if (at.receiver.toString() !== i.payer || i.recipient !== i.payer)
    throw new TxnError("TXN_WRONG_RECEIVER", "opt-in receiver is not the account");
  if (at.assetId !== BigInt(i.asset.asaId) || at.assetId !== network(i).usdcAsaId || at.assetId !== 10458941n) {
    throw new TxnError("TXN_WRONG_ASSET", "opt-in asset is not TestNet USDC (10458941)");
  }
  if (at.amount !== 0n) throw new TxnError("TXN_WRONG_AMOUNT", "opt-in amount must be exactly 0");
  if (at.assetSender) throw new TxnError("TXN_FORBIDDEN_FIELD", "clawback (assetSender) is not allowed");
  if (at.closeRemainderTo) throw new TxnError("TXN_FORBIDDEN_FIELD", "asset close-out is not allowed");
  if (t.group) throw new TxnError("TXN_GROUP_INVALID", "an opt-in must not carry a group id");
  if ((t.fee ?? 0n) > optInFeeCap(maxFee)) throw new TxnError("TXN_FEE_TOO_HIGH", "opt-in fee exceeds the policy ceiling");
  if (!eqBytes(t.lease, leaseFor(i))) throw new TxnError("TXN_BINDING_MISMATCH", "lease is not bound to this intent");
  if (new TextDecoder().decode(t.note ?? new Uint8Array()) !== OPTIN_TXN_NOTE) {
    throw new TxnError("TXN_BINDING_MISMATCH", "opt-in note is not the fixed note");
  }
  const fv = t.firstValid;
  const lv = t.lastValid;
  if (fv < 1n || lv < fv || lv - fv > MAX_TXN_LIFETIME_ROUNDS) throw new TxnError("TXN_VALIDITY_INVALID", "invalid validity range");
  if (fv > anchor.round + 1n) throw new TxnError("TXN_VALIDITY_INVALID", "firstValid is ahead of the chain anchor");
  if (lv > maxLastValid(i, anchor))
    throw new TxnError("TXN_LAST_VALID_AFTER_EXPIRY", "lastValid could be reached after the intent expires");
  if (plan.firstValid !== fv.toString() || plan.lastValid !== lv.toString()) {
    throw new TxnError("TXN_VALIDITY_INVALID", "plan metadata does not match the bytes");
  }
  const txId = t.txId();
  if (plan.txId !== txId) throw new TxnError("TXN_TXID_MISMATCH", "plan txId does not match the opt-in bytes");
  return { txId, firstValid: fv, lastValid: lv };
}
