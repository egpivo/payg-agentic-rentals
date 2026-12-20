// Payment journal (Task 005.3): payments.json next to the secrets (0600, owner-only lock, atomic
// writes, bound to one provider URL). One record per paymentId; transitions are validated.
//
//   proposed ──► authorized ──► signed ──► submitted ──► confirmed
//      │            │  ▲           │           │   ▲
//      │            │  └(re-auth)  │           ▼   │
//      │            │              └────────► unknown ──► confirmed / rejected
//      ▼            ▼                          │
//   rejected     rejected                      ▼
//                                          rejected (only on definitive evidence)
//
// `authorized` carries a signingClaim while a signer may be running (see coordinator.ts).
// confirmed and rejected are terminal. Once `signed`, the record keeps its txId and signed
// bytes for ever and is never signed again.
import { z } from "zod";
import { ProtectedJsonFile, StoreError } from "../protected-file.ts";
import { PaymentIntent } from "./intent.ts";

export const PaymentState = z.enum(["proposed", "authorized", "signed", "submitted", "confirmed", "unknown", "rejected"]);
export type PaymentState = z.infer<typeof PaymentState>;

export const TRANSITIONS: Readonly<Record<PaymentState, readonly PaymentState[]>> = {
  proposed: ["authorized", "rejected"],
  authorized: ["authorized", "signed", "rejected"],
  signed: ["submitted", "unknown"],
  submitted: ["confirmed", "unknown", "rejected"],
  unknown: ["submitted", "confirmed", "unknown", "rejected"],
  confirmed: [],
  rejected: [],
};
export const canTransition = (from: PaymentState, to: PaymentState) => TRANSITIONS[from].includes(to);

export const SigningClaim = z.strictObject({
  claimId: z.string(),
  pid: z.number().int(),
  host: z.string(),
  claimedAt: z.number().int(),
  policyHash: z.string(),
  /** outcome_unknown: the backend was invoked and its result is ambiguous (Task 005.3.2). */
  status: z.enum(["signing", "outcome_unknown"]).default("signing"),
});

/** The exact unsigned transaction group authorized for this payment (Task 005.4). */
export const TransactionPlan = z.strictObject({
  groupB64: z.array(z.string()).min(1).max(16),
  paymentIndex: z.number().int().nonnegative(),
  txId: z.string(),
  groupIdB64: z.string().nullable(),
  firstValid: z.string().regex(/^[0-9]+$/),
  lastValid: z.string().regex(/^[0-9]+$/),
  anchor: z.strictObject({ round: z.string().regex(/^[0-9]+$/), timeSec: z.number().int() }),
});

export const ClaimResolutionEntry = z.strictObject({
  claim: SigningClaim,
  /** txId of the transaction the resolved claim was for (null for pre-005.4 records). */
  txId: z.string().nullable().default(null),
  disposition: z.enum(["abandon", "reauthorize", "void_expired"]),
  evidence: z.string(),
  signerVerdict: z.enum(["no_signature", "signature_exists", "unknown"]),
  chainVerdict: z.enum(["absent_final", "absent_window_open", "present", "unknown", "not_checked"]),
  /** Task 005.4.1: chain round of the observation behind chainVerdict (null if not checked). */
  chainObservedRound: z.string().nullable().default(null),
  /** Only void_expired sets this: a replacement payment (NEW paymentId, chosen by the owner) is safe. */
  replacementPermitted: z.boolean(),
  resolvedAt: z.number().int(),
  resolverPid: z.number().int(),
  resolverHost: z.string(),
});

export const PaymentRecord = z.strictObject({
  paymentId: z.string(),
  providerUrl: z.string(),
  sessionId: z.string(),
  intent: PaymentIntent,
  intentHash: z.string(),
  state: PaymentState,
  authorization: z
    .strictObject({
      decision: z.enum(["allow", "deny"]),
      reasons: z.array(z.string()),
      policyHash: z.string().nullable(),
      decidedAt: z.number().int(),
    })
    .nullable(),
  /**
   * Durable, cross-process signing claim (Task 005.3.1). Taken atomically with the authorization
   * under the journal lock; only its owner may call the signing backend. Cleared only when the
   * signed bytes are persisted, when the payment is rejected, or when the guard refused BEFORE the
   * backend was called. A claim left by a crashed process is never taken over automatically.
   */
  signingClaim: SigningClaim.nullable().default(null),
  /**
   * The authorized unsigned group (Task 005.4). Written atomically with the authorization and
   * claim; its txId is the txId of any signature for this claim. Replaced only by a NEW
   * authorization of an unsigned payment (after a pre-backend refusal or owner reauthorize).
   */
  transaction: TransactionPlan.nullable().default(null),
  /** Append-only audit of every owner resolution of a signing claim (Task 005.3.4). */
  claimResolutions: z.array(ClaimResolutionEntry).default([]),
  signature: z
    .strictObject({
      txId: z.string(),
      signedTxnB64: z.string(),
      signerId: z.string(),
      signedAt: z.number().int(),
      /** x402 paymentGroup for submission: unsigned fee payer txn(s) + the signed payment. */
      paymentGroupB64: z.array(z.string()).default([]),
      paymentIndex: z.number().int().nonnegative().default(0),
    })
    .nullable(),
  submission: z.strictObject({
    attempts: z.number().int(),
    lastAttemptAt: z.number().int().nullable(),
    lastResult: z.string().nullable(),
  }),
  outcome: z.strictObject({ code: z.string(), evidence: z.string().nullable(), at: z.number().int() }).nullable(),
  history: z.array(z.strictObject({ state: PaymentState, at: z.number().int(), note: z.string().nullable() })),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type PaymentRecord = z.infer<typeof PaymentRecord>;

export const JournalData = z.strictObject({
  version: z.literal(1),
  providerUrl: z.string().min(1),
  payments: z.array(PaymentRecord),
});
export type JournalData = z.infer<typeof JournalData>;

export class JournalError extends Error {
  constructor(
    readonly code: "ILLEGAL_TRANSITION" | "UNKNOWN_PAYMENT",
    message: string,
  ) {
    super(message);
  }
}

export class PaymentJournal {
  private readonly f: ProtectedJsonFile<JournalData>;

  constructor(
    home: string,
    readonly providerUrl: string,
    opts: { onLoad?: (d: JournalData) => void; lockTimeoutMs?: number; syncDir?: (dir: string) => Promise<void> } = {},
  ) {
    this.f = new ProtectedJsonFile<JournalData>(
      home,
      "payments",
      {
        label: "payment journal",
        create: () => ({ version: 1, providerUrl, payments: [] }),
        encode: (d) => JournalData.parse(d),
        decode: (raw) => {
          const r = JournalData.safeParse(raw);
          if (!r.success) throw new StoreError("SECRETS_CORRUPT", "payment journal has an unexpected shape");
          opts.onLoad?.(r.data); // register secrets before any other check
          if (r.data.providerUrl !== providerUrl || r.data.payments.some((p) => p.providerUrl !== providerUrl)) {
            throw new StoreError("SECRETS_PROVIDER_MISMATCH", "payment journal is bound to a different provider URL");
          }
          return r.data;
        },
      },
      { lockTimeoutMs: opts.lockTimeoutMs, syncDir: opts.syncDir },
    );
  }

  read() {
    return this.f.read();
  }

  /** Snapshot without creating the journal file (null if it does not exist yet). */
  readExisting() {
    return this.f.readExisting();
  }

  update<R>(fn: (d: JournalData) => R): Promise<R> {
    return this.f.update(fn);
  }

  /** Validated transition inside a locked update. Throws ILLEGAL_TRANSITION. */
  static transition(
    rec: PaymentRecord,
    to: PaymentState,
    at: number,
    patch: Partial<Omit<PaymentRecord, "state" | "history" | "paymentId" | "intent" | "intentHash">> = {},
    note: string | null = null,
  ) {
    if (!canTransition(rec.state, to)) {
      throw new JournalError("ILLEGAL_TRANSITION", `illegal payment transition ${rec.state} → ${to}`);
    }
    Object.assign(rec, patch);
    rec.state = to;
    rec.updatedAt = at;
    rec.history.push({ state: to, at, note });
  }
}
