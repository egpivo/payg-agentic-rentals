// Evidence sources for owner resolution of signing claims (Task 005.3.4). Interfaces only; the
// mocks live in tests. Every source answers "unknown" when it cannot be certain, and every
// caller treats a throw, a missing source or an unexpected answer as "unknown" (fail closed).
import type { PaymentIntent } from "./intent.ts";

/**
 * Signer-side evidence: the signing service's own audit record for this intent.
 * - "no_signature": the signer GUARANTEES it never produced and will never produce a signature
 *   for this intent (e.g. its audit log shows the request was never processed and the request
 *   has been revoked). This is the ONLY evidence that permits `reauthorize`.
 * - "signature_exists": a signature was produced (even if we never received it).
 * - "unknown": anything else.
 */
export type SignerAuditVerdict = "no_signature" | "signature_exists" | "unknown";
export interface SignerAudit {
  verdict(q: { paymentId: string; intentHash: string; claimId: string }): Promise<SignerAuditVerdict>;
}

/**
 * Chain-side evidence for one intent's transfer (payer → recipient, asset, amount) within
 * [notBefore, validUntil].
 * - "absent_final": the source's view is final PAST validUntil and contains no such transfer.
 *   Must never be returned while the window is still open (temporary absence proves nothing).
 * - "present": such a transfer exists.
 * - "unknown": anything else.
 */
export type ChainVerdict = "absent_final" | "present" | "unknown";
export interface ChainEvidence {
  verdict(q: {
    intent: PaymentIntent;
    notBefore: number;
    validUntil: number;
    nowSec: number;
    /** Task 005.4: the exact txId any signature under the claim would have, and its lastValid round. */
    txId: string | null;
    lastValidRound: string | null;
  }): Promise<ChainVerdict>;
}

/**
 * Validity: since Task 005.4 the bound lastValid ≤ intent.expiresAt is ENFORCED on the decoded
 * transaction bytes (algorand.ts, at build time and in GuardedSigner right before signing), under
 * the assumption that a round takes at most MAX_ROUND_SEC. VOID_GRACE_SEC absorbs clock and
 * round-time skew; only after expiresAt + VOID_GRACE_SEC may an unseen signature be treated as
 * void, and only together with "absent_final" chain evidence (which can be checked against the
 * exact txId and lastValid round now journaled with the claim).
 */
export const VOID_GRACE_SEC = 120;
export const signatureValidUntil = (i: PaymentIntent) => i.expiresAt + VOID_GRACE_SEC;

export async function askSigner(src: SignerAudit | undefined, q: Parameters<SignerAudit["verdict"]>[0]): Promise<SignerAuditVerdict> {
  if (!src) return "unknown";
  try {
    const v = await src.verdict(q);
    return v === "no_signature" || v === "signature_exists" ? v : "unknown";
  } catch {
    return "unknown";
  }
}

export async function askChain(src: ChainEvidence | undefined, q: Parameters<ChainEvidence["verdict"]>[0]): Promise<ChainVerdict> {
  if (!src) return "unknown";
  if (!(q.nowSec > q.validUntil)) return "unknown"; // never accept absence inside the window
  try {
    const v = await src.verdict(q);
    return v === "absent_final" || v === "present" ? v : "unknown";
  } catch {
    return "unknown";
  }
}
