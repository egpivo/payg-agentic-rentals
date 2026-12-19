// USDC opt-in execution (Task 005.7; reworked for PR #10 findings A4-P2-1 / A4-P2-2, 2026-12-20).
//
// The opt-in is NOT a separate signing path. It is an `asset_optin` intent driven through the
// ordinary PaymentCoordinator:
//
//   opt-in intent → policy (assetOptIn branch) → journal(authorized + signingClaim + plan/txId)
//   → GuardedSigner (re-checks authorization, policy, and the opt-in BYTES via validateOptInPlan)
//   → journal(signed bytes) → AlgodOptInSubmitter (POST the SAME bytes) → chain evidence (algod
//   pending-transaction lookup: confirmed-round)
//
// Consequences: the key is only ever used through GuardedSigner → KeystoreSigningBackend; a signing
// outcome that is unknown keeps the durable claim (never re-signed; owner resolution only); a lost
// submission response leaves the payment `unknown` and a re-run recovers it by resubmitting /
// looking up the SAME signed bytes. The paymentId is deterministic per account, so a re-run (also
// after a process restart) always finds the journaled record instead of creating a new signature.
// Nothing here calls signMessage.
import type { Logger } from "../../log.ts";
import { Redactor, stderrLogger } from "../../log.ts";
import type { ChainParamsSource } from "../algorand.ts";
import { holdsExposure, PaymentCoordinator, PaymentError, type PaymentStatus, registerJournalSecrets } from "../coordinator.ts";
import { buildOptInIntent, OPTIN_PROVIDER_URL, OPTIN_PURPOSE, optInPaymentId } from "../intent.ts";
import { PaymentJournal } from "../journal.ts";
import { TESTNET_CAIP2 } from "../keystore.ts";
import { KeystoreSigningBackend } from "../keystore-backend.ts";
import { PaymentAuthority, type SpendingPolicy, StaticPolicySource } from "../policy.ts";
import { GuardedSigner, type SigningBackend } from "../signer.ts";
import type { PaymentSubmitter, SubmitRequest, SubmitResult } from "../submitter.ts";
import type { UnlockedKey } from "../unlock.ts";
import { asUint, checkBaseUrl, checkTimeout, defaultFetch, type FetchLike, requestJson } from "./http.ts";
import { type Readiness, TESTNET_USDC_ASA } from "./usdc-account.ts";

export const OPTIN_ASA_ID = TESTNET_USDC_ASA.toString();
/** Default fee ceiling (µALGO) of the opt-in policy: the TestNet minimum fee plus headroom. */
export const OPTIN_DEFAULT_MAX_FEE = 2000n;

/**
 * The policy used by the opt-in runner: it permits ONLY the asset_optin of TestNet USDC for a fee
 * ≤ maxFee. Every payment is denied (zero limits, empty provider/recipient allow-lists).
 */
export function optInOnlyPolicy(maxFee: bigint = OPTIN_DEFAULT_MAX_FEE): SpendingPolicy {
  return {
    version: 1,
    maxPerTx: "0",
    maxPerSession: "0",
    maxPerDay: "0",
    allowedProviders: [],
    allowedRecipients: [],
    allowedAssets: [{ network: TESTNET_CAIP2, asaId: OPTIN_ASA_ID }],
    allowedNetworks: [TESTNET_CAIP2],
    assetOptIn: { network: TESTNET_CAIP2, asaId: OPTIN_ASA_ID, maxFee: maxFee.toString() },
  };
}

/**
 * Submitter for opt-in transactions: POST the journaled signed bytes to ONE algod, and look the
 * txId up in algod's pending-transaction endpoint. Never returns `rejected` (it cannot prove that a
 * signed opt-in can never execute); doubts stay `pending` → journal `unknown` → recovery.
 */
export class AlgodOptInSubmitter implements PaymentSubmitter {
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;
  constructor(cfg: { algodUrl: string; timeoutMs: number; fetchImpl?: FetchLike }) {
    this.url = checkBaseUrl(cfg.algodUrl, "algod");
    this.timeoutMs = checkTimeout(cfg.timeoutMs, "algod");
    this.fetchImpl = cfg.fetchImpl ?? defaultFetch;
  }

  private check(req: SubmitRequest) {
    if (req.intent.purpose !== OPTIN_PURPOSE || req.paymentGroupB64.length !== 1 || req.paymentGroupB64[0] !== req.signedTxnB64) {
      throw new Error("opt-in submitter accepts only a single signed opt-in transaction");
    }
  }

  async submit(req: SubmitRequest): Promise<SubmitResult> {
    this.check(req);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.url}/v2/transactions`, {
        method: "POST",
        headers: { "Content-Type": "application/x-binary" },
        body: Buffer.from(req.signedTxnB64, "base64"),
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      return { kind: "pending", reason: "submit_no_answer" };
    }
    const body = (await res.json().catch(() => null)) as { txId?: unknown } | null;
    if (res.status !== 200 || body?.txId !== req.txId) return { kind: "pending", reason: `submit_http_${res.status}` };
    return this.lookup(req);
  }

  async lookup(req: SubmitRequest): Promise<SubmitResult> {
    this.check(req);
    let r: Awaited<ReturnType<typeof requestJson>>;
    try {
      r = await requestJson(this.fetchImpl, `${this.url}/v2/transactions/pending/${encodeURIComponent(req.txId)}`, this.timeoutMs);
    } catch {
      return { kind: "pending", reason: "lookup_failed" };
    }
    const b = r.body as Record<string, unknown> | null;
    if (r.status !== 200 || !b || typeof b !== "object") return { kind: "pending", reason: `lookup_http_${r.status}` };
    const round = asUint(b["confirmed-round"]);
    if (round !== null && round > 0n) return { kind: "confirmed", evidence: `algod:confirmed-round:${round}` };
    return { kind: "pending", reason: "not_confirmed" };
  }
}

/**
 * Wrap the existing KeystoreSigningBackend so the key is zeroized right after its single use
 * (lifecycle only: the signature itself is produced by KeystoreSigningBackend behind GuardedSigner).
 */
export function lockingKeystoreBackend(key: UnlockedKey): SigningBackend {
  const inner = new KeystoreSigningBackend(key);
  return {
    id: inner.id,
    async sign(req) {
      try {
        return await inner.sign(req);
      } finally {
        key.lock();
      }
    },
  };
}

export type OptInOutcome =
  | { kind: "confirmed"; txId: string; recovered: boolean }
  | { kind: "already_opted_in" }
  | { kind: "refused"; reason: string }
  | { kind: "unknown"; txId: string | null; reason: string };

export interface OptInRunDeps {
  account: string;
  /** Directory of the opt-in payment journal (0700; created if absent). */
  journalHome: string;
  /** The signing backend behind GuardedSigner (CLI: lockingKeystoreBackend; tests: a mock). */
  backend: SigningBackend | null;
  chain: ChainParamsSource;
  readiness: { check(address: string, usdcNeeded: bigint): Promise<Readiness> };
  submitter: PaymentSubmitter;
  maxFee?: bigint;
  ttlSec?: number;
  nowSec?: () => number;
  log?: Logger;
}

const OPEN = new Set(["signed", "submitted", "unknown"]);

export async function runUsdcOptIn(o: OptInRunDeps): Promise<OptInOutcome> {
  const nowSec = o.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const redactor = new Redactor();
  const log = o.log ?? stderrLogger(redactor);
  const policy = new StaticPolicySource(optInOnlyPolicy(o.maxFee ?? OPTIN_DEFAULT_MAX_FEE));
  const authority = new PaymentAuthority();
  const journal = new PaymentJournal(o.journalHome, OPTIN_PROVIDER_URL, { onLoad: registerJournalSecrets(redactor) });
  const coordinator = new PaymentCoordinator({
    journal,
    policy,
    authority,
    signer: new GuardedSigner(o.backend, policy, authority.verifier(), nowSec),
    submitter: o.submitter,
    binding: { providerUrl: OPTIN_PROVIDER_URL, network: TESTNET_CAIP2, payer: o.account },
    sessionId: "asset-optin",
    nowSec,
    log,
    redactor,
    chain: o.chain,
  });
  const prefix = `${optInPaymentId(o.account, OPTIN_ASA_ID, 0).slice(0, -1)}`;
  let paymentId = "";
  const done = (s: PaymentStatus, recovered: boolean): OptInOutcome =>
    s.state === "confirmed"
      ? { kind: "confirmed", txId: s.txId as string, recovered }
      : s.state === "rejected"
        ? { kind: "refused", reason: `journal_rejected:${s.reason ?? "unknown"}` }
        : { kind: "unknown", txId: s.txId, reason: `state_${s.state}` };
  const fail = async (e: unknown): Promise<OptInOutcome> => {
    if (!(e instanceof PaymentError)) return { kind: "refused", reason: `error:${(e as { code?: string })?.code ?? "unexpected"}` };
    const st = paymentId ? await coordinator.status(paymentId).catch(() => null) : null;
    if (e.code === "PAYMENT_UNKNOWN" || e.code === "SIGNING_OUTCOME_UNKNOWN" || e.code === "SIGNING_CLAIM_UNRESOLVED") {
      return { kind: "unknown", txId: st?.txId ?? null, reason: e.code };
    }
    return { kind: "refused", reason: e.code };
  };

  try {
    // 1. the journal first: an existing attempt is recovered, NEVER re-created or re-signed
    const attempts = ((await journal.readExisting())?.payments ?? []).filter((p) => p.paymentId.startsWith(prefix));
    const live = attempts.find((p) => p.state !== "rejected");
    if (live) {
      paymentId = live.paymentId;
      if (live.state === "confirmed") return done(await coordinator.status(paymentId), true);
      if (OPEN.has(live.state)) return done(await coordinator.recover(paymentId), true);
      return done(await coordinator.pay(live.intent), true); // proposed/authorized: claim rules apply
    }
    // a rejected attempt that may still carry a valid signature blocks any new one (owner decision)
    if (attempts.some((p) => holdsExposure(p))) return { kind: "refused", reason: "earlier_attempt_may_be_valid" };
    // 2. readiness (read-only): funded and not yet opted in
    const ready = await o.readiness.check(o.account, 0n);
    if (ready.status === "ready") return { kind: "already_opted_in" };
    if (ready.status === "unknown") return { kind: "refused", reason: `readiness_unknown:${ready.reason}` };
    if (ready.reasons.includes("account_not_funded")) return { kind: "refused", reason: "account_not_funded" };
    if (!ready.reasons.includes("not_opted_in_usdc")) return { kind: "refused", reason: `not_ready:${ready.reasons.join(",")}` };
    // 3. a fresh asset_optin intent through the coordinator (policy → journal → GuardedSigner → submit)
    const intent = buildOptInIntent({
      account: o.account,
      network: TESTNET_CAIP2,
      asaId: OPTIN_ASA_ID,
      attempt: attempts.length + 1,
      nowSec: nowSec(),
      ttlSec: o.ttlSec ?? 300,
    });
    paymentId = intent.paymentId;
    return done(await coordinator.pay(intent), false);
  } catch (e) {
    return fail(e);
  }
}
