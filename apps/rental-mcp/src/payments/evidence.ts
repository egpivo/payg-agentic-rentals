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
 * Chain-side evidence for one claim's transaction (Task 005.4.1, A1).
 *
 * The source reports a RAW OBSERVATION, not a conclusion: whether the exact txId is on chain, and
 * the chain round at which that answer was observed (from the same authoritative response, e.g.
 * an indexer search carrying its own current-round). The coordinator, not the source, decides:
 * a transaction can never confirm once the chain is past its lastValid round, so absence is final
 * only if observedRound > lastValid (the round journaled with the claim). Wall-clock time and the
 * MAX_ROUND_SEC planning estimate are never treated as proof that the window has closed.
 * - "present": the txId is confirmed on chain (observedRound is informational).
 * - "absent": not found as of observedRound.
 * - "unknown": anything else (no answer, inconsistent backend, ...).
 */
export interface ChainObservation {
  status: "absent" | "present" | "unknown";
  /** Decimal round the answer refers to; required for "absent" to count as final. */
  observedRound: string | null;
}
export type ChainVerdict = "absent_final" | "absent_window_open" | "present" | "unknown";
export interface ChainEvidence {
  observe(q: { intent: PaymentIntent; txId: string; lastValidRound: string }): Promise<ChainObservation>;
}

/**
 * Wall-clock precondition only (cheap, avoids querying while the window is obviously open). It is
 * NECESSARY, never SUFFICIENT: void_expired additionally needs observedRound > lastValid.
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

const ROUND = /^(0|[1-9][0-9]{0,19})$/;

/** Classify a chain observation against the journaled lastValid round (fail closed). */
export async function askChain(
  src: ChainEvidence | undefined,
  q: { intent: PaymentIntent; txId: string | null; lastValidRound: string | null },
): Promise<{ verdict: ChainVerdict; observedRound: string | null }> {
  if (!src || !q.txId || !q.lastValidRound || !ROUND.test(q.lastValidRound)) return { verdict: "unknown", observedRound: null };
  let o: ChainObservation;
  try {
    o = await src.observe({ intent: q.intent, txId: q.txId, lastValidRound: q.lastValidRound });
  } catch {
    return { verdict: "unknown", observedRound: null };
  }
  const round = typeof o?.observedRound === "string" && ROUND.test(o.observedRound) ? o.observedRound : null;
  if (o?.status === "present") return { verdict: "present", observedRound: round };
  if (o?.status !== "absent" || round === null) return { verdict: "unknown", observedRound: round };
  return { verdict: BigInt(round) > BigInt(q.lastValidRound) ? "absent_final" : "absent_window_open", observedRound: round };
}
