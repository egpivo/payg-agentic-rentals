// Signer boundary (Task 005.3).
// GuardedSigner sits in front of an injected SigningBackend and independently re-checks, before
// every signature:
//   1. a backend is configured (no fallback signer exists)
//   2. an authorization is present and its MAC verifies (issued by the PaymentAuthority)
//   3. the intent is valid and unexpired, and its hash equals the authorized hash
//   4. the current policy is the authorized policy (same hash) and its static rules still pass
//   5. (Task 005.4) the transaction plan is the authorized one (planHash = authorization.txnHash)
//      and its BYTES decode to exactly the intent's payment (validatePaymentGroup), including
//      lastValid ≤ the intent expiry bound; for an `asset_optin` intent (PR #10) the bytes must be
//      exactly the 0-amount self opt-in allowed by policy.assetOptIn (validateOptInPlan)
// Only then is the backend asked to sign exactly those unsigned bytes. Its output must be a signed
// transaction whose inner bytes are identical to them, with the authorized txId; anything else is
// an ambiguous outcome (a signature over something exists). Key material never passes through this module; a
// production backend (wallet, KMS, hardware) is out of scope for this task.
import { createPrivateKey, createPublicKey, sign as cryptoSign, randomBytes } from "node:crypto";
import { Address } from "@algorandfoundation/algokit-utils/common";
import { decodeTransaction, encodeSignedTransaction, type Transaction } from "@algorandfoundation/algokit-utils/transact";
import {
  algorandSigningMessage,
  checkSignedPayment,
  DEFAULT_LIMITS,
  type PaymentPlan,
  planHash,
  submissionGroup,
  TxnError,
  type TxnLimits,
  validateOptInPlan,
  validatePaymentGroup,
} from "./algorand.ts";
import { IntentError, intentHash, OPTIN_PURPOSE, type PaymentIntent, validateIntent } from "./intent.ts";
import { type Authorization, loadPolicySnapshot, type PolicySource, staticViolations } from "./policy.ts";

export interface SignedPayment {
  txId: string;
  /** Signed transaction bytes, base64. Secret-equivalent until submitted: never logged/returned. */
  signedTxnB64: string;
  signerId: string;
}

/**
 * Backend failure contract (Task 005.3.2). A backend may throw DefinitiveSigningFailure ONLY when
 * it guarantees that no signature was or will be produced for this call (e.g. it refused before
 * touching key material). ANY other throw, a timeout, a lost response, or a malformed result is
 * an AMBIGUOUS outcome: a signature may exist. The guard reports it as SIGNER_OUTCOME_UNKNOWN.
 */
export class DefinitiveSigningFailure extends Error {
  override readonly name = "DefinitiveSigningFailure";
}

/** What a backend is asked to sign: exactly these (already validated) unsigned bytes. */
export interface SigningRequest {
  intent: PaymentIntent;
  /** base64 of the raw unsigned payment transaction (the bytes to sign). */
  unsignedTxnB64: string;
  /** txId of those bytes, for the backend's own audit log. */
  txId: string;
}

export interface SigningBackend {
  readonly id: string;
  /**
   * Return the signed transaction (base64 msgpack SignedTransaction) for exactly
   * request.unsignedTxnB64. Validity contract: never alter the transaction.
   */
  sign(request: SigningRequest): Promise<SignedPayment>;
}

/** What the guard returns after verifying the backend's output. */
export interface GuardedSignature extends SignedPayment {
  /** x402 paymentGroup for submission (fee payer txn unsigned + this signed payment). */
  paymentGroupB64: string[];
  paymentIndex: number;
}

export type SignerErrorCode =
  | "SIGNER_UNAVAILABLE"
  | "SIGNER_UNAUTHORIZED"
  | "SIGNER_POLICY_CHANGED"
  | "SIGNER_POLICY_DENIED"
  | "SIGNER_FAILED"
  | "SIGNER_OUTCOME_UNKNOWN"
  | "INTENT_ALTERED"
  | "INTENT_EXPIRED"
  | "INTENT_INVALID"
  | "TXN_ALTERED"
  | "TXN_INVALID";

/** Codes the guard raises BEFORE the backend is invoked (provably nothing was signed). */
export const PRE_BACKEND_CODES: ReadonlySet<SignerErrorCode> = new Set([
  "SIGNER_UNAVAILABLE",
  "SIGNER_UNAUTHORIZED",
  "SIGNER_POLICY_CHANGED",
  "SIGNER_POLICY_DENIED",
  "INTENT_ALTERED",
  "INTENT_EXPIRED",
  "INTENT_INVALID",
  "TXN_ALTERED",
  "TXN_INVALID",
]);

export class SignerError extends Error {
  constructor(
    readonly code: SignerErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export class GuardedSigner {
  constructor(
    private readonly backend: SigningBackend | null,
    private readonly policy: PolicySource,
    private readonly verify: (a: Authorization) => boolean,
    private readonly nowSec: () => number,
    private readonly limits: TxnLimits = DEFAULT_LIMITS,
  ) {}

  async sign(
    intent: PaymentIntent,
    plan: PaymentPlan | null | undefined,
    authorization: Authorization | null | undefined,
  ): Promise<GuardedSignature> {
    if (!this.backend) throw new SignerError("SIGNER_UNAVAILABLE", "no signing backend is configured");
    if (!authorization || !this.verify(authorization)) throw new SignerError("SIGNER_UNAUTHORIZED", "missing or invalid authorization");
    let valid: PaymentIntent;
    try {
      valid = validateIntent(intent, this.nowSec());
    } catch (e) {
      const code = e instanceof IntentError && e.code === "INTENT_EXPIRED" ? "INTENT_EXPIRED" : "INTENT_INVALID";
      throw new SignerError(code, "intent rejected by the signer");
    }
    if (authorization.paymentId !== valid.paymentId || authorization.intentHash !== intentHash(valid)) {
      throw new SignerError("INTENT_ALTERED", "intent differs from the authorized intent");
    }
    if (!(this.nowSec() < authorization.expiresAt)) throw new SignerError("INTENT_EXPIRED", "authorization has expired");
    // Linearization point of signature validity: this re-read of the CURRENT policy, immediately
    // before the backend call. A policy edited after this read applies to later payments only.
    const snap = await loadPolicySnapshot(this.policy).catch(() => null);
    if (!snap?.policy || snap.hash !== authorization.policyHash) {
      throw new SignerError("SIGNER_POLICY_CHANGED", "the policy changed since authorization");
    }
    if (staticViolations(snap.policy, valid).length > 0) throw new SignerError("SIGNER_POLICY_DENIED", "policy denies this intent");

    // Task 005.4: the exact authorized bytes, re-validated by decoding them, right before signing.
    if (!plan || planHash(plan) !== authorization.txnHash) {
      throw new SignerError("TXN_ALTERED", "transaction differs from the authorized transaction");
    }
    try {
      if (valid.purpose === OPTIN_PURPOSE) {
        // PR #10: opt-in bytes validated against the CURRENT (authorized) policy's opt-in fee cap.
        // staticViolations above already refused an opt-in when policy.assetOptIn is absent.
        const cap = snap.policy.assetOptIn;
        if (!cap) throw new TxnError("TXN_WRONG_TYPE", "opt-in is not permitted by the policy");
        validateOptInPlan(plan, valid, this.nowSec(), BigInt(cap.maxFee));
      } else {
        validatePaymentGroup(plan, valid, this.nowSec(), this.limits);
      }
    } catch (e) {
      if (e instanceof TxnError && e.code === "TXN_INTENT_EXPIRED") throw new SignerError("INTENT_EXPIRED", "intent has expired");
      throw new SignerError("TXN_INVALID", `transaction rejected by the signer (${e instanceof TxnError ? e.code : "TXN_MALFORMED"})`);
    }
    const unsignedTxnB64 = plan.groupB64[plan.paymentIndex];

    let out: SignedPayment;
    try {
      out = await this.backend.sign({ intent: valid, unsignedTxnB64, txId: plan.txId });
    } catch (e) {
      // Only the backend's explicit, contractual guarantee proves that nothing was signed.
      if (e instanceof DefinitiveSigningFailure) throw new SignerError("SIGNER_FAILED", "signing backend refused; nothing was signed");
      throw new SignerError("SIGNER_OUTCOME_UNKNOWN", "signing backend outcome is unknown");
    }
    if (!out || typeof out.txId !== "string" || !out.txId || typeof out.signedTxnB64 !== "string" || !out.signedTxnB64) {
      // The backend ran and returned something unusable: a signature may still exist.
      throw new SignerError("SIGNER_OUTCOME_UNKNOWN", "signing backend returned an invalid result");
    }
    try {
      // The signed transaction must be exactly the authorized bytes, with the authorized txId.
      checkSignedPayment(plan, out.signedTxnB64, out.txId);
    } catch {
      // Something was signed, but not what was authorized (or not verifiably): fail closed.
      throw new SignerError("SIGNER_OUTCOME_UNKNOWN", "signed transaction does not match the authorized transaction");
    }
    return {
      txId: plan.txId,
      signedTxnB64: out.signedTxnB64,
      signerId: this.backend.id,
      paymentGroupB64: submissionGroup(plan, out.signedTxnB64),
      paymentIndex: plan.paymentIndex,
    };
  }
}

/**
 * TEST ONLY. Decodes the unsigned bytes with the real SDK and wraps them in a real msgpack
 * SignedTransaction whose 64-byte "signature" is an HMAC under a random in-memory seed: it is NOT
 * an Ed25519 signature, would never verify on chain, and no private key exists anywhere.
 */
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/**
 * TEST ONLY (Task 005.4.1). An ephemeral Ed25519 key for the mock backend: 32 random bytes per test
 * run, held only in memory and in this process's environment so that child processes of the
 * same run (restart tests) sign as the same payer. Never written to disk, never reused across
 * runs, never a TestNet or MainNet key.
 */
const TEST_SEED_ENV = "PAYG_TEST_EPHEMERAL_ED25519_SEED";
export function ephemeralTestSeed(): Buffer {
  const cur = process.env[TEST_SEED_ENV];
  if (cur && /^[0-9a-f]{64}$/.test(cur)) return Buffer.from(cur, "hex");
  const seed = randomBytes(32);
  process.env[TEST_SEED_ENV] = seed.toString("hex");
  return seed;
}
/** Algorand address of an Ed25519 seed (test helper). */
export function testAddressOf(seed: Buffer): string {
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
  const pub = createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(-32);
  return new Address(new Uint8Array(pub)).toString();
}

/**
 * TEST ONLY backend. Produces REAL Ed25519 signatures with an ephemeral test key (default: the
 * run's ephemeralTestSeed, whose address is the test payer), so GuardedSigner's signature
 * verification is exercised end to end. Never used outside tests; there is no production signer.
 */
export class MockSigningBackend implements SigningBackend {
  readonly id = "mock";
  readonly calls: string[] = [];
  /** Thrown BEFORE signing (use DefinitiveSigningFailure for a contractual refusal). */
  fail: Error | null = null;
  /** Thrown AFTER the signature was produced (lost response / timeout after completion). */
  failAfterSigning: Error | null = null;
  /** Returned AFTER the signature was produced, instead of the result. */
  malformedAfterSigning: unknown = undefined;
  /** Misbehaviour: sign an altered copy of the transaction instead of the requested bytes. */
  tamper: ((t: Transaction) => Transaction) | null = null;
  /** Misbehaviour: report this txId instead of the real one. */
  reportTxId: string | null = null;
  /** Every signature actually produced (whether or not the caller received it). */
  readonly produced: string[] = [];
  readonly producedFor: string[] = [];
  private readonly key: ReturnType<typeof createPrivateKey>;
  constructor(seed: Buffer = ephemeralTestSeed()) {
    this.key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
  }
  async sign(req: SigningRequest): Promise<SignedPayment> {
    this.calls.push(req.intent.paymentId);
    if (this.fail) throw this.fail;
    const out = this.produce(req);
    this.produced.push(out.txId);
    this.producedFor.push(req.intent.paymentId);
    if (this.failAfterSigning) throw this.failAfterSigning;
    if (this.malformedAfterSigning !== undefined) return this.malformedAfterSigning as SignedPayment;
    return this.reportTxId ? { ...out, txId: this.reportTxId } : out;
  }
  private produce(req: SigningRequest): SignedPayment {
    let txn = decodeTransaction(new Uint8Array(Buffer.from(req.unsignedTxnB64, "base64")));
    if (this.tamper) txn = this.tamper(txn);
    const sig = new Uint8Array(cryptoSign(null, algorandSigningMessage(txn), this.key));
    const signedTxnB64 = Buffer.from(encodeSignedTransaction({ txn, sig })).toString("base64");
    return { txId: txn.txId(), signedTxnB64, signerId: this.id };
  }
}
