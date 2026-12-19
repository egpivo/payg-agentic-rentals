// Shared fixtures for payment tests (in-process and child-process). Mocks only: no wallet, no
// network, no facilitator.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Redactor, stderrLogger } from "../src/log.ts";
import {
  buildPaymentGroup,
  type ChainEvidence,
  type ChainObservation,
  type ChainParamsSource,
  type ChainView,
  ephemeralTestSeed,
  GuardedSigner,
  MockSigningBackend,
  PaymentAuthority,
  PaymentCoordinator,
  type PaymentIntent,
  PaymentJournal,
  type PaymentSubmitter,
  type PolicySource,
  registerJournalSecrets,
  type SignerAudit,
  type SignerAuditVerdict,
  type SigningBackend,
  type SpendingPolicy,
  StaticPolicySource,
  type SubmitRequest,
  type SubmitResult,
  testAddressOf,
} from "../src/payments/index.ts";

export const PROVIDER = "http://127.0.0.1:8402";
export const NETWORK = "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe";
export const ASA = "10458941";
// Checksummed addresses derived from random 32-byte values (no private key exists for them).
/** Task 005.4.1: the payer is the address of this run's ephemeral test key (see ephemeralTestSeed). */
export const PAYER = testAddressOf(ephemeralTestSeed());
export const RECIPIENT = "VRCQ32CWGQVZIIUWZQGW26VIRTJPLTFPEM4KMFPZ3WSKRW5WH723ZSRMGI";
export const OTHER = "ZQROFSY6EJVL73V2HQERXMMEAANDJTGMPR2DIOBLZBPWVLGBNOSCD7W7OE";
/** Fee payer (facilitator) of the sponsored group, as in Phase 0 (axfer fee 0). Random-derived. */
export const FEE_PAYER = "3EKMVQCJPVY4YGOQAHIXEYLJEYT6U7HSN6IJRPSBADABFKMXQRKRTFGXKI";
export const TESTNET_GENESIS_B64 = "SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe1J4hfqaZv6I=";
/** Round anchor used by default: an (arbitrary) TestNet round, produced 2 s before NOW. */
export const ANCHOR_ROUND = 70_301_000n;
export const NOW = 1_800_000_000;

export const policy = (over: Partial<SpendingPolicy> = {}): SpendingPolicy => ({
  version: 1,
  maxPerTx: "100000",
  maxPerSession: "150000",
  maxPerDay: "250000",
  allowedProviders: [PROVIDER],
  allowedRecipients: [RECIPIENT],
  allowedAssets: [{ network: NETWORK, asaId: ASA }],
  allowedNetworks: [NETWORK],
  ...over,
});

export const intent = (over: Partial<PaymentIntent> = {}): PaymentIntent => ({
  version: 1,
  paymentId: "pay-000000001",
  requestId: "req-000000001",
  rentalId: "rnt_test",
  providerUrl: PROVIDER,
  network: NETWORK,
  payer: PAYER,
  recipient: RECIPIENT,
  asset: { asaId: ASA },
  amount: "50000",
  expiresAt: NOW + 90,
  purpose: "rental_activation",
  createdAt: NOW,
  feePayer: FEE_PAYER,
  ...over,
});

/** Unsigned plan for an intent from the default mock chain view (real SDK encoding). */
export const planFor = (i: PaymentIntent, now = NOW, view?: ChainView) => buildPaymentGroup(i, view ?? new MockChainParams().current, now);

/** TEST ONLY chain parameters (no algod, no network). Mutable for tests. */
export class MockChainParams implements ChainParamsSource {
  calls = 0;
  fail: Error | null = null;
  current: ChainView = {
    genesisHashB64: TESTNET_GENESIS_B64,
    genesisId: "testnet-v1.0",
    anchor: { round: ANCHOR_ROUND, timeSec: NOW - 2 },
    minFee: 1000n,
    feePerByte: 0n,
  };
  async view(): Promise<ChainView> {
    this.calls++;
    if (this.fail) throw this.fail;
    return { ...this.current, anchor: { ...this.current.anchor } };
  }
}

type Behavior = (req: SubmitRequest) => Promise<SubmitResult>;

/** A mock "chain + provider": txIds that were submitted land in a ledger (optionally a file). */
export class MockSubmitter implements PaymentSubmitter {
  readonly submits: string[] = [];
  readonly lookups: string[] = [];
  /** Per-call behaviors for submit(); default: record in the ledger and confirm. */
  queue: Behavior[] = [];
  constructor(readonly ledgerFile?: string) {}
  private ledger(): string[] {
    if (!this.ledgerFile) return this.mem;
    return existsSync(this.ledgerFile) ? JSON.parse(readFileSync(this.ledgerFile, "utf8")) : [];
  }
  private mem: string[] = [];
  record(txId: string) {
    const l = this.ledger();
    if (!l.includes(txId)) l.push(txId); // idempotent by txId
    if (this.ledgerFile) writeFileSync(this.ledgerFile, JSON.stringify(l));
    else this.mem = l;
  }
  has(txId: string) {
    return this.ledger().includes(txId);
  }
  ledgerTxIds() {
    return [...this.ledger()];
  }
  async submit(req: SubmitRequest): Promise<SubmitResult> {
    this.submits.push(req.txId);
    const b = this.queue.shift();
    if (b) return b(req);
    this.record(req.txId);
    return { kind: "confirmed", evidence: `mock:${req.txId}` };
  }
  async lookup(req: SubmitRequest): Promise<SubmitResult> {
    this.lookups.push(req.txId);
    return this.has(req.txId) ? { kind: "confirmed", evidence: `mock:${req.txId}` } : { kind: "pending", reason: "not_seen" };
  }
}

/**
 * TEST ONLY signer audit. Answers from what a mock backend actually produced (or from a file of
 * produced signatures, for child processes). `forced` overrides the answer.
 */
export class MockSignerAudit implements SignerAudit {
  forced: SignerAuditVerdict | null = null;
  readonly queries: string[] = [];
  constructor(private readonly source: { backend?: MockSigningBackend | null; producedFile?: string }) {}
  async verdict(q: { paymentId: string }): Promise<SignerAuditVerdict> {
    this.queries.push(q.paymentId);
    if (this.forced) return this.forced;
    if (this.source.producedFile) {
      const lines = existsSync(this.source.producedFile) ? readFileSync(this.source.producedFile, "utf8").split("\n") : [];
      return lines.some((l) => l.split(" ")[1] === q.paymentId) ? "signature_exists" : "no_signature";
    }
    if (!this.source.backend) return "unknown";
    return this.source.backend.producedFor.includes(q.paymentId) ? "signature_exists" : "no_signature";
  }
}

/**
 * TEST ONLY chain evidence (Task 005.4.1: raw observations with a round).
 * `answer` shorthand: "absent_final" → absent at lastValid+1; "absent_window_open" → absent at
 * lastValid; "present"; "unknown". `observation` overrides it verbatim.
 */
export class MockChainEvidence implements ChainEvidence {
  answer: "absent_final" | "absent_window_open" | "present" | "unknown" = "unknown";
  observation: ChainObservation | null = null;
  readonly queries: { txId: string; firstValidRound: string; lastValidRound: string }[] = [];
  async observe(q: { txId: string; firstValidRound: string; lastValidRound: string }): Promise<ChainObservation> {
    this.queries.push({ txId: q.txId, firstValidRound: q.firstValidRound, lastValidRound: q.lastValidRound });
    if (this.observation) return this.observation;
    const lv = BigInt(q.lastValidRound);
    const range = { searchedFromRound: q.firstValidRound, searchedToRound: q.lastValidRound };
    switch (this.answer) {
      case "absent_final":
        return { status: "absent", observedRound: String(lv + 1n), ...range };
      case "absent_window_open":
        return { status: "absent", observedRound: String(lv), ...range };
      case "present":
        return { status: "present", observedRound: String(lv), ...range };
      default:
        return { status: "unknown", observedRound: null, searchedFromRound: null, searchedToRound: null };
    }
  }
}

export function makeCoordinator(opts: {
  home: string;
  policySource?: PolicySource;
  backend?: SigningBackend | null;
  submitter?: PaymentSubmitter;
  sessionId?: string;
  now?: () => number;
  syncDir?: (dir: string) => Promise<void>;
  signerAudit?: SignerAudit;
  chainEvidence?: ChainEvidence;
  chain?: ChainParamsSource;
}) {
  const lines: string[] = [];
  const redactor = new Redactor();
  const log = stderrLogger(redactor, (l) => lines.push(l));
  const journal = new PaymentJournal(opts.home, PROVIDER, { onLoad: registerJournalSecrets(redactor), syncDir: opts.syncDir });
  const authority = new PaymentAuthority();
  const policySource = opts.policySource ?? new StaticPolicySource(policy());
  const nowSec = opts.now ?? (() => NOW);
  const backend = opts.backend === undefined ? new MockSigningBackend() : opts.backend;
  const signer = new GuardedSigner(backend, policySource, authority.verifier(), nowSec);
  const submitter = opts.submitter ?? new MockSubmitter();
  const signerAudit = opts.signerAudit ?? new MockSignerAudit({ backend: backend instanceof MockSigningBackend ? backend : null });
  const chainEvidence = opts.chainEvidence ?? new MockChainEvidence();
  const chain = opts.chain ?? new MockChainParams();
  const coordinator = new PaymentCoordinator({
    journal,
    policy: policySource,
    authority,
    signer,
    submitter,
    binding: { providerUrl: PROVIDER, network: NETWORK, payer: PAYER },
    sessionId: opts.sessionId ?? "session-1",
    nowSec,
    log,
    redactor,
    signerAudit,
    chainEvidence,
    chain,
  });
  // Tests that pass a non-mock backend keep their own reference to it.
  return {
    coordinator,
    journal,
    authority,
    signer,
    backend: backend as MockSigningBackend | null,
    submitter,
    lines,
    redactor,
    signerAudit,
    chainEvidence,
    chain,
  };
}

/**
 * A policy the test can change at precise points: `hooks[n]` runs during the n-th load, with
 * `phase` "before" (the change is seen by this load) or "after" (this load already read the old
 * policy). Load 1 = coordinator authorization, load 2 = signer verification.
 */
export class HookedPolicySource implements PolicySource {
  loads = 0;
  hooks = new Map<number, { phase: "before" | "after"; run: () => Promise<void> | void }>();
  constructor(public current: SpendingPolicy) {}
  async load() {
    const n = ++this.loads;
    const h = this.hooks.get(n);
    if (h?.phase === "before") await h.run();
    const snapshot = structuredClone(this.current);
    if (h?.phase === "after") await h.run();
    return snapshot;
  }
}
