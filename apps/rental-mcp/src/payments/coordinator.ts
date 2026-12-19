// Payment coordinator (Task 005.3): the only path from a payment intent to a submitted payment.
//
//   pay(intent):  validate → journal(proposed) → policy (under the journal lock, with cumulative
//                 spend) → authorized → GuardedSigner → journal(signed: txId + bytes) →
//                 journal(submitted) → submitter.submit → confirmed | unknown | rejected
//
// Cross-process signing (Task 005.3.1)
// - Authorization and a durable signingClaim {claimId, pid, host} are written in ONE locked
//   journal update: the AUTHORIZATION LINEARIZATION POINT. Spend limits are evaluated there,
//   against an immutable policy snapshot whose hash is bound into the authorization.
// - Only the claim owner calls the signer. Any other caller (another process, or this process
//   after its flight ended) gets SIGNING_IN_PROGRESS / SIGNING_CLAIM_UNRESOLVED and signs nothing.
// - A claim is never taken over automatically (a dead PID or a timeout does not prove that a
//   signer stopped): it is released only by persisting the signed bytes, by a guard refusal that
//   provably happened before the backend was called, by rejection, or by the owner via
//   resolveSigningClaim().
// - The signer re-reads the current policy just before the backend call; if its hash differs
//   from the authorized one, the authorization is void, the claim is released (the backend was
//   not called) and the next attempt re-authorizes with spend limits re-evaluated.
//
// Invariants
// - Nothing is signed without a fresh authorization from PaymentAuthority, and nothing is
//   submitted unless the signed bytes and txId are durably in the journal first.
// - A paymentId is bound to one intent hash; reusing it with other parameters is refused.
// - Once signed, a payment is NEVER signed again: retries and recovery resubmit the same bytes or
//   look up the same txId. A lost response leaves it `unknown`, not failed.
// - Transitions are monotonic (see journal.ts); a late result never regresses a terminal state.
// - Signed bytes never leave the core: public views expose only non-secret fields.
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { Logger, Redactor } from "../log.ts";
import { StoreError } from "../protected-file.ts";
import {
  buildOptInPlan,
  buildPaymentGroup,
  type ChainParamsSource,
  DEFAULT_LIMITS,
  MAX_FEE_PER_TXN,
  planHash,
  TxnError,
  type TxnLimits,
} from "./algorand.ts";
import { askChain, askSigner, type ChainEvidence, type SignerAudit, signatureValidUntil } from "./evidence.ts";
import { assertBinding, IntentError, intentHash, OPTIN_PURPOSE, type PaymentIntent, validateIntent } from "./intent.ts";
import { type JournalData, PaymentJournal, type PaymentRecord } from "./journal.ts";
import { evaluatePolicy, loadPolicySnapshot, type PaymentAuthority, type PolicySource, utcDay } from "./policy.ts";
import { type GuardedSigner, PRE_BACKEND_CODES, SignerError } from "./signer.ts";
import type { PaymentSubmitter, SubmitRequest, SubmitResult } from "./submitter.ts";

export class PaymentError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly paymentId?: string,
  ) {
    super(message);
  }
}

/** The only view of a payment that may leave the payment core (tool output, logs). */
export interface PaymentStatus {
  paymentId: string;
  rentalId: string;
  state: PaymentRecord["state"];
  amount: string;
  asaId: string;
  recipient: string;
  network: string;
  txId: string | null;
  reason: string | null;
}

export const publicStatus = (r: PaymentRecord): PaymentStatus => ({
  paymentId: r.paymentId,
  rentalId: r.intent.rentalId,
  state: r.state,
  amount: r.intent.amount,
  asaId: r.intent.asset.asaId,
  recipient: r.intent.recipient,
  network: r.intent.network,
  txId: r.signature?.txId ?? null,
  reason: r.outcome?.code ?? (r.authorization?.decision === "deny" ? r.authorization.reasons.join(",") : null),
});

/** An authorization is short-lived: it must be used by the signer right away. */
export const AUTHORIZATION_TTL_SEC = 60;

const HOST = hostname();
const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

const COUNTED = new Set(["authorized", "signed", "submitted", "unknown", "confirmed"]);

/**
 * Task 005.4.1 (A3): financial exposure is separate from workflow state. A payment still counts
 * against the limits while a valid transaction for it may exist, even after its workflow ended:
 * - every live or confirmed state (COUNTED), and
 * - a `rejected` record that may still carry a valid signature: an abandoned claim
 *   (SIGNING_ABANDONED: "a signature may exist"), or any record whose signed bytes exist
 *   (a provider/facilitator rejection does not destroy bytes that remain valid until lastValid).
 * Exposure is released only by evidence: a definitive signing failure (no signature), owner
 * `reauthorize` (signer guarantees no signature) or `void_expired` (chain past lastValid, absent).
 */
/** Exposure that is not (yet) confirmed spending: it may still execute, so it is risk, not history. */
export function isOutstanding(p: Pick<PaymentRecord, "state" | "signature" | "outcome" | "authorization">): boolean {
  return holdsExposure(p) && p.state !== "confirmed";
}

export function holdsExposure(p: Pick<PaymentRecord, "state" | "signature" | "outcome" | "authorization">): boolean {
  if (p.authorization?.decision !== "allow") return false;
  if (COUNTED.has(p.state)) return true;
  if (p.state !== "rejected") return false;
  if (p.outcome?.code === "VOID_EXPIRED_ABSENT") return false;
  return p.outcome?.code === "SIGNING_ABANDONED" || p.signature != null;
}

export interface CoordinatorDeps {
  journal: PaymentJournal;
  policy: PolicySource;
  authority: PaymentAuthority;
  signer: GuardedSigner;
  submitter: PaymentSubmitter;
  /** Binding of this wallet/session. */
  binding: { providerUrl: string; network: string; payer: string };
  sessionId: string;
  nowSec: () => number;
  log: Logger;
  redactor: Redactor;
  /** Chain parameters (genesis, round anchor, fees) for building the transaction (Task 005.4). */
  chain: ChainParamsSource;
  /** Payer fee ceiling; default: 0 µALGO (only fee-payer-sponsored groups). */
  txnLimits?: TxnLimits;
  /** Signer-side audit evidence for owner resolution (absent → "unknown", fail closed). */
  signerAudit?: SignerAudit;
  /** Chain-side evidence for owner resolution (absent → "unknown", fail closed). */
  chainEvidence?: ChainEvidence;
}

/** Register signed bytes with the redactor whenever the journal is loaded. */
export const registerJournalSecrets = (redactor: Redactor) => (d: JournalData) => {
  for (const p of d.payments) if (p.signature) redactor.add(p.signature.signedTxnB64);
};

/**
 * Owner-only resolution input (see resolveSigningClaim). Each disposition carries the owner's
 * explicit statement; the coordinator additionally VERIFIES the evidence it can check.
 */
export type ClaimResolution = { evidence: string; remoteSignerConfirmedStopped?: true } & (
  | {
      /** Conservative: the payment is rejected and never signed again. A signature may exist. */
      disposition: "abandon";
      ownerAcknowledgesSignatureMayExist: true;
    }
  | {
      /** Same paymentId may be signed again after a fresh authorization. Requires signer audit = no_signature. */
      disposition: "reauthorize";
      ownerConfirmsNoSignatureExists: true;
    }
  | {
      /** Any earlier signature is void: window closed + definitive chain absence. Replacement (new paymentId) permitted. */
      disposition: "void_expired";
      ownerConfirmsChainChecked: true;
    }
);

const RESOLUTION_MESSAGES: Record<string, string> = {
  UNKNOWN_PAYMENT: "no such payment",
  NO_UNRESOLVED_CLAIM: "the payment has no unresolved signing claim",
  CLAIM_OWNER_ALIVE: "the process holding the signing claim is still alive; it may still sign",
  REMOTE_EVIDENCE_REQUIRED: "the claim is held on another host; external evidence that its signer stopped is required",
  REAUTHORIZE_EVIDENCE_INSUFFICIENT:
    "the signer has not established that no signature exists; use abandon, or void_expired after the validity window",
  REAUTHORIZE_INTENT_EXPIRED: "the intent has expired; it cannot be re-signed (use void_expired or abandon)",
  VALIDITY_WINDOW_OPEN: "an earlier signature could still be valid; wait until the validity window has closed",
  CHAIN_ABSENCE_UNPROVEN: "definitive chain absence after the validity window has not been established",
  ROUND_WINDOW_OPEN: "the chain has not yet passed the transaction's lastValid round; absence is not final",
  NO_TRANSACTION_BOUND: "no transaction (txId, lastValid) is journaled for this claim; its validity cannot be bounded",
  PAYMENT_ON_CHAIN: "a matching transfer exists on chain; this claim must be reconciled, not resolved",
};

export class PaymentCoordinator {
  private readonly inflight = new Map<string, Promise<PaymentStatus>>();

  constructor(private readonly d: CoordinatorDeps) {
    if (d.journal.providerUrl !== d.binding.providerUrl) throw new Error("journal and binding use different provider URLs");
  }

  /** Single-flight per paymentId inside this process (cross-process safety comes from the journal). */
  private once(paymentId: string, fn: () => Promise<PaymentStatus>) {
    const cur = this.inflight.get(paymentId);
    if (cur) return cur;
    const p = fn().finally(() => this.inflight.delete(paymentId));
    this.inflight.set(paymentId, p);
    return p;
  }

  async status(paymentId: string): Promise<PaymentStatus> {
    const rec = (await this.journal((d) => d.payments.find((p) => p.paymentId === paymentId) ?? null)) as PaymentRecord | null;
    if (!rec) throw new PaymentError("UNKNOWN_PAYMENT", "no such payment", false, paymentId);
    return publicStatus(rec);
  }

  pay(raw: PaymentIntent): Promise<PaymentStatus> {
    let intent: PaymentIntent;
    try {
      intent = validateIntent(raw, Number.NEGATIVE_INFINITY); // schema only: expiry is decided in run()
      assertBinding(intent, this.d.binding);
    } catch (e) {
      const code = e instanceof IntentError ? e.code : "INTENT_INVALID";
      return Promise.reject(new PaymentError(code, "payment intent rejected", false, (raw as { paymentId?: string })?.paymentId));
    }
    return this.once(intent.paymentId, () => this.run(intent));
  }

  /** Resolve every payment whose outcome is open (signed / submitted / unknown) without signing. */
  async recoverAll(): Promise<PaymentStatus[]> {
    const open = (await this.journal((d) =>
      d.payments.filter((p) => ["signed", "submitted", "unknown"].includes(p.state)),
    )) as PaymentRecord[];
    const out: PaymentStatus[] = [];
    for (const r of open) out.push(await this.recover(r.paymentId));
    return out;
  }

  recover(paymentId: string): Promise<PaymentStatus> {
    return this.once(paymentId, async () => {
      const rec = (await this.journal((d) => d.payments.find((p) => p.paymentId === paymentId) ?? null)) as PaymentRecord | null;
      if (!rec) throw new PaymentError("UNKNOWN_PAYMENT", "no such payment", false, paymentId);
      return this.resolveSigned(rec, "lookup");
    });
  }

  // ---------------------------------------------------------------- pipeline
  private async run(intent: PaymentIntent): Promise<PaymentStatus> {
    const now = this.d.nowSec();
    const hash = intentHash(intent);
    // 1. propose (or find): one paymentId ↔ one intent hash
    const expired = !(now < intent.expiresAt);
    const rec = (await this.journal((d) => {
      const found = d.payments.find((p) => p.paymentId === intent.paymentId);
      if (found) return found;
      if (expired) return null; // a new, expired intent is never recorded
      const fresh: PaymentRecord = {
        paymentId: intent.paymentId,
        providerUrl: this.d.binding.providerUrl,
        sessionId: this.d.sessionId,
        intent,
        intentHash: hash,
        state: "proposed",
        authorization: null,
        signingClaim: null,
        transaction: null,
        claimResolutions: [],
        signature: null,
        submission: { attempts: 0, lastAttemptAt: null, lastResult: null },
        outcome: null,
        history: [{ state: "proposed", at: now, note: null }],
        createdAt: now,
        updatedAt: now,
      };
      d.payments.push(fresh);
      return fresh;
    })) as PaymentRecord | null;
    if (!rec) throw new PaymentError("INTENT_EXPIRED", "payment intent has expired", false, intent.paymentId);
    // Existing payments are matched (paymentId + intent hash) BEFORE expiry is considered, so a
    // signed payment can always be recovered with its original bytes.
    if (rec.intentHash !== hash) {
      throw new PaymentError("DUPLICATE_PAYMENT_ID", "paymentId was already used with different parameters", false, intent.paymentId);
    }
    if (intentHash(rec.intent) !== rec.intentHash) {
      // The stored intent no longer matches its stored hash: the journal was altered.
      await this.terminal(rec.paymentId, "rejected", "INTENT_ALTERED");
      throw new PaymentError("INTENT_ALTERED", "stored payment intent was altered", false, rec.paymentId);
    }
    switch (rec.state) {
      case "confirmed":
      case "rejected":
        return publicStatus(rec);
      case "signed":
      case "submitted":
      case "unknown":
        return this.resolveSigned(rec, "submit"); // never re-sign
      default:
        if (rec.signingClaim) throw this.claimError(rec);
        if (expired) {
          await this.terminal(rec.paymentId, "rejected", "INTENT_EXPIRED");
          throw new PaymentError("INTENT_EXPIRED", "payment intent expired before it was signed", false, rec.paymentId);
        }
        return this.authorizeSignSubmit(rec);
    }
  }

  private claimError(rec: PaymentRecord): PaymentError {
    const c = rec.signingClaim as NonNullable<PaymentRecord["signingClaim"]>;
    // Fail closed either way; the code only tells the owner whether a signer may still be running.
    const orphaned = c.status === "outcome_unknown" || (c.host === HOST && (c.pid === process.pid || !pidAlive(c.pid)));
    return orphaned
      ? new PaymentError(
          "SIGNING_CLAIM_UNRESOLVED",
          "an earlier signing attempt did not finish; explicit owner resolution is required",
          false,
          rec.paymentId,
        )
      : new PaymentError("SIGNING_IN_PROGRESS", "another process is signing this payment", true, rec.paymentId);
  }

  /**
   * OWNER-ONLY explicit resolution of an unfinished or ambiguous signing claim. Never an MCP tool,
   * never automatic. pay()/recover() never bypass a claim.
   *
   * Preconditions for EVERY disposition (re-checked inside the journal lock):
   * - the payment is `authorized`, holds a claim and has no persisted signature (signed /
   *   submitted / unknown payments are recovered with their original bytes, never resolved here);
   * - same host: the holder PID is not alive and this process is not mid-flight (CLAIM_OWNER_ALIVE);
   *   other host: the owner confirms the remote signer stopped (REMOTE_EVIDENCE_REQUIRED).
   *
   * abandon      → rejected (SIGNING_ABANDONED). No signer/chain evidence needed: it only
   *                removes the ability to sign. A signature may exist; no replacement is permitted.
   * reauthorize  → `authorized` with no claim/authorization; the next pay() needs a fresh
   *                authorization. Requires: intent unexpired AND SignerAudit = "no_signature".
   *                Chain absence is NOT accepted here (temporary absence proves nothing).
   * void_expired → rejected (VOID_EXPIRED_ABSENT, replacementPermitted). Requires: now past the
   *                signature validity window (intent.expiresAt + VOID_GRACE_SEC) AND
   *                ChainEvidence = "absent_final". A replacement needs a NEW paymentId, created
   *                explicitly by the owner; nothing here creates one.
   *
   * Async evidence is gathered first; then one locked update re-verifies that the SAME claim is
   * still unresolved, so concurrent resolvers serialize (losers: NO_UNRESOLVED_CLAIM). Every
   * resolution is appended to `claimResolutions` with the claim, verdicts and evidence reference.
   */
  async resolveSigningClaim(paymentId: string, ack: ClaimResolution): Promise<PaymentStatus> {
    const a = ack as Partial<Record<string, unknown>> | undefined;
    const confirmed =
      !!a &&
      typeof a.evidence === "string" &&
      a.evidence.trim().length >= 8 &&
      ((a.disposition === "abandon" && a.ownerAcknowledgesSignatureMayExist === true) ||
        (a.disposition === "reauthorize" && a.ownerConfirmsNoSignatureExists === true) ||
        (a.disposition === "void_expired" && a.ownerConfirmsChainChecked === true));
    if (!confirmed) {
      throw new PaymentError(
        "RESOLUTION_NOT_CONFIRMED",
        "a disposition with its explicit owner statement and an evidence reference is required",
        false,
        paymentId,
      );
    }
    const refuse = (code: string): never => {
      this.d.log.warn("payment.claim_resolution_refused", { paymentId, code });
      throw new PaymentError(
        code,
        RESOLUTION_MESSAGES[code] ?? "refused",
        code === "CLAIM_OWNER_ALIVE" || code === "VALIDITY_WINDOW_OPEN",
        paymentId,
      );
    };
    const holderCheck = (r: PaymentRecord): string | null => {
      const c = r.signingClaim;
      if (r.state !== "authorized" || !c || r.signature) return "NO_UNRESOLVED_CLAIM";
      if (c.host === HOST) {
        const ownFlight = c.pid === process.pid && this.inflight.has(paymentId);
        if (ownFlight || (c.pid !== process.pid && pidAlive(c.pid))) return "CLAIM_OWNER_ALIVE";
      } else if (ack.remoteSignerConfirmedStopped !== true) {
        return "REMOTE_EVIDENCE_REQUIRED";
      }
      return null;
    };

    // 1. snapshot + preconditions (cheap, before asking external evidence sources)
    const snap = (await this.journal((d) => d.payments.find((p) => p.paymentId === paymentId) ?? null)) as PaymentRecord | null;
    if (!snap) refuse("UNKNOWN_PAYMENT");
    const rec0 = snap as PaymentRecord;
    const pre = holderCheck(rec0);
    if (pre) refuse(pre);
    const claim0 = rec0.signingClaim as NonNullable<PaymentRecord["signingClaim"]>;

    // 2. evidence, per disposition
    const now = this.d.nowSec();
    const signerVerdict = await askSigner(this.d.signerAudit, { paymentId, intentHash: rec0.intentHash, claimId: claim0.claimId });
    let chainVerdict: "absent_final" | "absent_window_open" | "present" | "unknown" | "not_checked" = "not_checked";
    let chainRound: string | null = null;
    if (ack.disposition === "reauthorize") {
      if (!(now < rec0.intent.expiresAt)) refuse("REAUTHORIZE_INTENT_EXPIRED");
      if (signerVerdict !== "no_signature") refuse("REAUTHORIZE_EVIDENCE_INSUFFICIENT");
    } else if (ack.disposition === "void_expired") {
      // wall clock: necessary precondition only (never proof the window closed)
      if (!(now > signatureValidUntil(rec0.intent))) refuse("VALIDITY_WINDOW_OPEN");
      // the transaction (txId + lastValid) must be journaled: without it the window is unbounded
      if (!rec0.transaction) refuse("NO_TRANSACTION_BOUND");
      const obs = await askChain(this.d.chainEvidence, {
        intent: rec0.intent,
        txId: rec0.transaction?.txId ?? null,
        firstValidRound: rec0.transaction?.firstValid ?? null,
        lastValidRound: rec0.transaction?.lastValid ?? null,
      });
      chainVerdict = obs.verdict;
      chainRound = obs.observedRound;
      if (obs.verdict === "present") refuse("PAYMENT_ON_CHAIN");
      if (obs.verdict === "absent_window_open") refuse("ROUND_WINDOW_OPEN");
      if (obs.verdict !== "absent_final") refuse("CHAIN_ABSENCE_UNPROVEN");
    }

    // 3. one locked update: the SAME claim must still be unresolved; then transition + audit entry
    const evidence = (ack.evidence as string).trim().slice(0, 200);
    const out = (await this.journal((d) => {
      const r = d.payments.find((p) => p.paymentId === paymentId) as PaymentRecord;
      const again = holderCheck(r);
      if (again) return { error: again };
      if (r.signingClaim?.claimId !== claim0.claimId) return { error: "NO_UNRESOLVED_CLAIM" };
      const at = this.d.nowSec();
      r.claimResolutions.push({
        claim: { ...(r.signingClaim as NonNullable<PaymentRecord["signingClaim"]>) },
        txId: r.transaction?.txId ?? null,
        disposition: ack.disposition,
        evidence,
        signerVerdict,
        chainVerdict,
        chainObservedRound: chainRound,
        replacementPermitted: ack.disposition === "void_expired",
        resolvedAt: at,
        resolverPid: process.pid,
        resolverHost: HOST,
      });
      const note = `owner resolution (${ack.disposition}) of claim ${claim0.claimId}: ${evidence}`;
      if (ack.disposition === "reauthorize") {
        PaymentJournal.transition(r, "authorized", at, { signingClaim: null, authorization: null }, note);
      } else {
        const code = ack.disposition === "abandon" ? "SIGNING_ABANDONED" : "VOID_EXPIRED_ABSENT";
        PaymentJournal.transition(r, "rejected", at, { signingClaim: null, outcome: { code, evidence: note, at } }, note);
      }
      return { record: r };
    })) as { error: string } | { record: PaymentRecord };
    if ("error" in out) refuse(out.error);
    const done = (out as { record: PaymentRecord }).record;
    this.d.log.warn("payment.claim_resolved", { paymentId, disposition: ack.disposition, state: done.state, signerVerdict, chainVerdict });
    return publicStatus(done);
  }

  private async authorizeSignSubmit(rec: PaymentRecord): Promise<PaymentStatus> {
    const snap = await loadPolicySnapshot(this.d.policy).catch((e) => {
      throw new PaymentError(
        "POLICY_UNREADABLE",
        e instanceof StoreError ? `policy unreadable (${e.code})` : "policy unreadable",
        false,
        rec.paymentId,
      );
    });
    const now = this.d.nowSec();
    // 1b. the exact unsigned transaction group, built from the intent and a chain anchor and
    //     validated by decoding its bytes (no state change if this fails: nothing is authorized)
    const view = await this.d.chain.view().catch(() => {
      throw new PaymentError("CHAIN_UNAVAILABLE", "chain parameters are unavailable", true, rec.paymentId);
    });
    let plan: ReturnType<typeof buildPaymentGroup>;
    try {
      plan =
        rec.intent.purpose === OPTIN_PURPOSE
          ? // PR #10: same pipeline; the fee cap comes from the policy (a policy without assetOptIn
            // is denied at the linearization point below and re-checked by the signer)
            buildOptInPlan(rec.intent, view, now, snap.policy?.assetOptIn ? BigInt(snap.policy.assetOptIn.maxFee) : MAX_FEE_PER_TXN)
          : buildPaymentGroup(rec.intent, view, now, this.d.txnLimits ?? DEFAULT_LIMITS);
    } catch (e) {
      const code = e instanceof TxnError ? e.code : "TXN_MALFORMED";
      throw new PaymentError(code, "the payment transaction could not be built for this intent", false, rec.paymentId);
    }
    const claimId = randomUUID();
    // 2. AUTHORIZATION LINEARIZATION POINT: one locked journal update evaluates the frozen policy
    //    snapshot with cumulative spend, records the decision and takes the signing claim.
    const decision = await this.journal((d) => {
      const r = d.payments.find((p) => p.paymentId === rec.paymentId) as PaymentRecord;
      if ((r.state !== "proposed" && r.state !== "authorized") || r.signingClaim) return { record: r, auth: null };
      let session = 0n;
      let day = 0n;
      const today = utcDay(now);
      for (const p of d.payments) {
        if (p.paymentId === r.paymentId || !holdsExposure(p) || !p.authorization) continue;
        const amt = BigInt(p.intent.amount);
        if (p.sessionId === this.d.sessionId) session += amt;
        // Gate A1.2: daily limit = spending authorized today PLUS every still-outstanding exposure
        // (unresolved, abandoned or signed-but-unsettled), whatever day or session it came from.
        // A UTC date change or a new session never makes a possibly executable payment vanish.
        // Confirmed spending counts only on the day it was authorized.
        if (utcDay(p.authorization.decidedAt) === today || isOutstanding(p)) day += amt;
      }
      const ev = evaluatePolicy(snap.policy, r.intent, { session, day });
      if (!ev.allowed) {
        PaymentJournal.transition(r, "rejected", now, {
          authorization: { decision: "deny", reasons: ev.violations, policyHash: snap.hash, decidedAt: now },
          outcome: { code: "POLICY_DENIED", evidence: ev.violations.join(","), at: now },
        });
        return { record: r, auth: null };
      }
      const ph = snap.hash as string;
      const replaced = r.transaction && r.transaction.txId !== plan.txId ? r.transaction.txId : null;
      PaymentJournal.transition(
        r,
        "authorized",
        now,
        {
          authorization: { decision: "allow", reasons: [], policyHash: ph, decidedAt: now },
          signingClaim: { claimId, pid: process.pid, host: HOST, claimedAt: now, policyHash: ph, status: "signing" },
          transaction: plan,
        },
        replaced ? `plan ${plan.txId} (replaces unsigned plan ${replaced})` : `plan ${plan.txId}`,
      );
      const auth = this.d.authority.issue({
        paymentId: r.paymentId,
        intentHash: r.intentHash,
        policyHash: ph,
        txnHash: planHash(plan),
        decidedAt: now,
        expiresAt: Math.min(r.intent.expiresAt, now + AUTHORIZATION_TTL_SEC),
      });
      return { record: r, auth };
    });
    if (!decision.auth) {
      const r = decision.record;
      if (r.state === "rejected" && r.outcome?.code === "POLICY_DENIED") {
        this.d.log.warn("payment.denied", { paymentId: rec.paymentId, reasons: r.authorization?.reasons ?? [] });
        throw new PaymentError(
          "POLICY_DENIED",
          `payment denied by policy: ${(r.authorization?.reasons ?? []).join(",")}`,
          false,
          rec.paymentId,
        );
      }
      if (r.state === "authorized" && r.signingClaim) throw this.claimError(r); // claimed elsewhere
      return this.run(r.intent); // moved on concurrently (e.g. signed elsewhere)
    }
    this.d.log.info("payment.authorized", { paymentId: rec.paymentId });

    // 3. sign as the claim owner (the signer re-validates everything independently)
    let signed: Awaited<ReturnType<GuardedSigner["sign"]>>;
    try {
      // sign exactly the plan written at the linearization point
      signed = await this.d.signer.sign(decision.record.intent, decision.record.transaction, decision.auth);
    } catch (e) {
      const code = e instanceof SignerError ? e.code : "SIGNER_OUTCOME_UNKNOWN"; // unexpected throw: ambiguous
      const preBackend = e instanceof SignerError && PRE_BACKEND_CODES.has(e.code);
      if (code === "SIGNER_POLICY_CHANGED") {
        // The backend was not called: void the authorization, release the claim, and let the
        // next attempt re-authorize against the new policy (spend limits re-evaluated).
        await this.journal((d) => {
          const r = d.payments.find((p) => p.paymentId === rec.paymentId) as PaymentRecord;
          if (r.state === "authorized" && r.signingClaim?.claimId === claimId) {
            PaymentJournal.transition(r, "authorized", this.d.nowSec(), { signingClaim: null }, "authorization void: policy changed");
          }
        }).catch(() => {});
        this.d.log.warn("payment.policy_changed", { paymentId: rec.paymentId });
        throw new PaymentError("POLICY_CHANGED", "the policy changed before signing; retry to re-authorize", true, rec.paymentId);
      }
      if (preBackend || code === "SIGNER_FAILED") {
        // Definitely nothing was signed: a guard refusal before the backend call, or the
        // backend's contractual DefinitiveSigningFailure. Rejected for good, claim released.
        await this.terminal(rec.paymentId, "rejected", code, claimId).catch(() => {});
        this.d.log.warn("payment.sign_refused", { paymentId: rec.paymentId, code, backendCalled: !preBackend });
        throw new PaymentError(code, "signing refused; nothing was signed", false, rec.paymentId);
      }
      // AMBIGUOUS: the backend was invoked and we cannot prove that no signature exists (timeout,
      // lost response, malformed result, unexpected error). Fail closed: keep the claim, mark it
      // outcome_unknown, never retry signing; only the owner can resolve it.
      await this.journal((d) => {
        const r = d.payments.find((p) => p.paymentId === rec.paymentId) as PaymentRecord;
        if (r.state === "authorized" && r.signingClaim?.claimId === claimId) {
          PaymentJournal.transition(
            r,
            "authorized",
            this.d.nowSec(),
            { signingClaim: { ...r.signingClaim, status: "outcome_unknown" } },
            "signing outcome unknown",
          );
        }
      }).catch(() => {}); // even if this write fails, the claim itself is already durable
      this.d.log.warn("payment.sign_outcome_unknown", { paymentId: rec.paymentId });
      throw new PaymentError(
        "SIGNING_OUTCOME_UNKNOWN",
        "the signing outcome is unknown; a signature may exist. Owner resolution is required; it will not be signed again",
        false,
        rec.paymentId,
      );
    }
    this.d.redactor.add(signed.signedTxnB64);

    // 4. persist signed bytes + txId BEFORE any submission; releases the claim
    let persisted: PaymentRecord;
    try {
      persisted = (await this.journal((d) => {
        const r = d.payments.find((p) => p.paymentId === rec.paymentId) as PaymentRecord;
        if (r.signingClaim?.claimId !== claimId)
          throw new PaymentError("SIGNING_CLAIM_LOST", "signing claim no longer held", false, rec.paymentId);
        // unreachable (the guard checked it); a mismatch keeps the claim (fail closed)
        if (r.transaction?.txId !== signed.txId) throw new Error("signed txId is not the journaled txId");
        PaymentJournal.transition(r, "signed", this.d.nowSec(), {
          signingClaim: null,
          signature: { ...signed, signedAt: this.d.nowSec() },
        });
        return r;
      })) as PaymentRecord;
    } catch (e) {
      // The claim stays in the journal: no process may sign again until the owner resolves it.
      this.d.log.warn("payment.persist_failed", { paymentId: rec.paymentId, stage: "signed" });
      if (e instanceof PaymentError && e.code === "SIGNING_CLAIM_LOST") throw e;
      throw new PaymentError(
        "PERSISTENCE_FAILED",
        "signed payment could not be recorded; it was NOT submitted and requires owner resolution",
        false,
        rec.paymentId,
      );
    }
    this.d.log.info("payment.signed", { paymentId: rec.paymentId, txId: signed.txId });
    return this.resolveSigned(persisted, "submit");
  }

  /** For a signed payment: (optionally look up, then) submit the SAME bytes. Never signs. */
  private async resolveSigned(rec: PaymentRecord, mode: "submit" | "lookup"): Promise<PaymentStatus> {
    if (rec.state === "confirmed" || rec.state === "rejected") return publicStatus(rec);
    if (!rec.signature) throw new PaymentError("NOT_SIGNED", "payment has not been signed", false, rec.paymentId);
    const req: SubmitRequest = {
      paymentId: rec.paymentId,
      txId: rec.signature.txId,
      signedTxnB64: rec.signature.signedTxnB64,
      intent: rec.intent,
      paymentGroupB64: rec.signature.paymentGroupB64,
      paymentIndex: rec.signature.paymentIndex,
    };

    if (mode === "lookup") {
      const found = await this.call(() => this.d.submitter.lookup(req));
      if (found.kind !== "pending") return this.apply(rec.paymentId, found);
    }
    // Mark the attempt durably before sending; a crash after this point is recovered by txId.
    try {
      await this.journal((d) => {
        const r = d.payments.find((p) => p.paymentId === rec.paymentId) as PaymentRecord;
        if (r.state === "signed" || r.state === "unknown") {
          PaymentJournal.transition(r, "submitted", this.d.nowSec(), {
            submission: { attempts: r.submission.attempts + 1, lastAttemptAt: this.d.nowSec(), lastResult: null },
          });
        } else if (r.state === "submitted") {
          r.submission = { attempts: r.submission.attempts + 1, lastAttemptAt: this.d.nowSec(), lastResult: null };
        }
      });
    } catch {
      throw new PaymentError("PERSISTENCE_FAILED", "submission could not be recorded; it was NOT sent", true, rec.paymentId);
    }
    const res = await this.call(() => this.d.submitter.submit(req));
    return this.apply(rec.paymentId, res);
  }

  /** Submitter calls: any throw/timeout is an unknown outcome. */
  private async call(fn: () => Promise<SubmitResult>): Promise<SubmitResult> {
    try {
      const r = await fn();
      if (!r || (r.kind !== "confirmed" && r.kind !== "rejected" && r.kind !== "pending"))
        return { kind: "pending", reason: "invalid submitter result" };
      return r;
    } catch (e) {
      return { kind: "pending", reason: (e as Error)?.name === "TimeoutError" ? "timeout" : "submit_error" };
    }
  }

  /** Monotonic application of a submission/lookup result. */
  private async apply(paymentId: string, res: SubmitResult): Promise<PaymentStatus> {
    const now = this.d.nowSec();
    const rec = (await this.journal((d) => {
      const r = d.payments.find((p) => p.paymentId === paymentId) as PaymentRecord;
      if (r.state === "confirmed" || r.state === "rejected") return r; // terminal: late results ignored
      const last = res.kind === "pending" ? `pending:${res.reason}` : res.kind;
      r.submission = { ...r.submission, lastResult: last };
      if (res.kind === "confirmed") {
        PaymentJournal.transition(r, "confirmed", now, { outcome: { code: "CONFIRMED", evidence: res.evidence, at: now } });
      } else if (res.kind === "rejected") {
        PaymentJournal.transition(r, "rejected", now, { outcome: { code: res.code, evidence: null, at: now } });
      } else if (r.state !== "unknown") {
        PaymentJournal.transition(r, "unknown", now, {}, res.reason);
      }
      return r;
    })) as PaymentRecord;
    const st = publicStatus(rec);
    this.d.log.info("payment.state", { paymentId, state: st.state, txId: st.txId });
    if (st.state === "unknown" || st.state === "submitted") {
      throw new PaymentError(
        "PAYMENT_UNKNOWN",
        "payment outcome unknown; it will be recovered by txId and never re-signed",
        true,
        paymentId,
      );
    }
    return st;
  }

  /** Reject an unsigned payment. A claimed one only by its claim owner (claimId). */
  private async terminal(paymentId: string, to: "rejected", code: string, claimId?: string) {
    const now = this.d.nowSec();
    await this.journal((d) => {
      const r = d.payments.find((p) => p.paymentId === paymentId);
      if (r && (r.state === "proposed" || r.state === "authorized") && (!r.signingClaim || r.signingClaim.claimId === claimId)) {
        PaymentJournal.transition(r, to, now, { signingClaim: null, outcome: { code, evidence: null, at: now } });
      }
    });
  }

  private async journal<R>(fn: (d: JournalData) => R): Promise<R> {
    try {
      return await this.d.journal.update(fn);
    } catch (e) {
      if (e instanceof PaymentError) throw e;
      if (e instanceof StoreError) {
        const code = e.code === "SECRETS_PROVIDER_MISMATCH" ? "PROVIDER_MISMATCH" : "PERSISTENCE_FAILED";
        throw new PaymentError(code, `payment journal unavailable (${e.code})`, e.code === "SECRETS_LOCK_TIMEOUT");
      }
      throw e;
    }
  }
}
