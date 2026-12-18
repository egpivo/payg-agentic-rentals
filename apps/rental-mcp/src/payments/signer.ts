// Signer boundary (Task 005.3).
// GuardedSigner sits in front of an injected SigningBackend and independently re-checks, before
// every signature:
//   1. a backend is configured (no fallback signer exists)
//   2. an authorization is present and its MAC verifies (issued by the PaymentAuthority)
//   3. the intent is valid and unexpired, and its hash equals the authorized hash
//   4. the current policy is the authorized policy (same hash) and its static rules still pass
// Only then is the backend asked to sign. Key material never passes through this module; a
// production backend (wallet, KMS, hardware) is out of scope for this task.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { canonicalJson } from "./canonical.ts";
import { IntentError, intentHash, type PaymentIntent, validateIntent } from "./intent.ts";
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

/** The only thing a backend is asked: sign exactly this (already validated) intent. */
export interface SigningBackend {
  readonly id: string;
  sign(intent: PaymentIntent): Promise<SignedPayment>;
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
  | "INTENT_INVALID";

/** Codes the guard raises BEFORE the backend is invoked (provably nothing was signed). */
export const PRE_BACKEND_CODES: ReadonlySet<SignerErrorCode> = new Set([
  "SIGNER_UNAVAILABLE",
  "SIGNER_UNAUTHORIZED",
  "SIGNER_POLICY_CHANGED",
  "SIGNER_POLICY_DENIED",
  "INTENT_ALTERED",
  "INTENT_EXPIRED",
  "INTENT_INVALID",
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
  ) {}

  async sign(intent: PaymentIntent, authorization: Authorization | null | undefined): Promise<SignedPayment> {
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

    let out: SignedPayment;
    try {
      out = await this.backend.sign(valid);
    } catch (e) {
      // Only the backend's explicit, contractual guarantee proves that nothing was signed.
      if (e instanceof DefinitiveSigningFailure) throw new SignerError("SIGNER_FAILED", "signing backend refused; nothing was signed");
      throw new SignerError("SIGNER_OUTCOME_UNKNOWN", "signing backend outcome is unknown");
    }
    if (!out || typeof out.txId !== "string" || !out.txId || typeof out.signedTxnB64 !== "string" || !out.signedTxnB64) {
      // The backend ran and returned something unusable: a signature may still exist.
      throw new SignerError("SIGNER_OUTCOME_UNKNOWN", "signing backend returned an invalid result");
    }
    return { txId: out.txId, signedTxnB64: out.signedTxnB64, signerId: this.backend.id };
  }
}

/**
 * TEST ONLY. Deterministic mock: "signs" by HMAC over the canonical intent with a random
 * in-memory seed. Produces no Algorand transaction and holds no real key.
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
  /** Every signature actually produced (whether or not the caller received it). */
  readonly produced: string[] = [];
  readonly producedFor: string[] = [];
  constructor(private readonly seed: Buffer = randomBytes(32)) {}
  async sign(intent: PaymentIntent): Promise<SignedPayment> {
    this.calls.push(intent.paymentId);
    if (this.fail) throw this.fail;
    const out = this.produce(intent);
    this.produced.push(out.txId);
    this.producedFor.push(intent.paymentId);
    if (this.failAfterSigning) throw this.failAfterSigning;
    if (this.malformedAfterSigning !== undefined) return this.malformedAfterSigning as SignedPayment;
    return out;
  }
  private produce(intent: PaymentIntent): SignedPayment {
    const body = canonicalJson(intent);
    const sig = createHmac("sha256", this.seed).update(body).digest("base64");
    const signedTxnB64 = Buffer.from(`${body}.${sig}`).toString("base64");
    const txId = createHash("sha256").update(signedTxnB64).digest("base64url").replace(/[-_]/g, "X").toUpperCase().slice(0, 52);
    return { txId, signedTxnB64, signerId: this.id };
  }
}
