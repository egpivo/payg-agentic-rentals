// Shared fixtures for payment tests (in-process and child-process). Mocks only: no wallet, no
// network, no facilitator.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Redactor, stderrLogger } from "../src/log.ts";
import {
  GuardedSigner,
  MockSigningBackend,
  PaymentAuthority,
  PaymentCoordinator,
  type PaymentIntent,
  PaymentJournal,
  type PaymentSubmitter,
  type PolicySource,
  registerJournalSecrets,
  type SpendingPolicy,
  StaticPolicySource,
  type SubmitRequest,
  type SubmitResult,
} from "../src/payments/index.ts";

export const PROVIDER = "http://127.0.0.1:8402";
export const NETWORK = "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe";
export const ASA = "10458941";
// Checksummed addresses derived from random 32-byte values (no private key exists for them).
export const PAYER = "IH5PMMLNOSN7LVXVFN37MZBCMF5ZQALZXTEJIPKBV7P6HST6JIT3RBGEKU";
export const RECIPIENT = "VRCQ32CWGQVZIIUWZQGW26VIRTJPLTFPEM4KMFPZ3WSKRW5WH723ZSRMGI";
export const OTHER = "ZQROFSY6EJVL73V2HQERXMMEAANDJTGMPR2DIOBLZBPWVLGBNOSCD7W7OE";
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
  ...over,
});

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

export function makeCoordinator(opts: {
  home: string;
  policySource?: PolicySource;
  backend?: MockSigningBackend | null;
  submitter?: PaymentSubmitter;
  sessionId?: string;
  now?: () => number;
  syncDir?: (dir: string) => Promise<void>;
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
  });
  return { coordinator, journal, authority, signer, backend, submitter, lines, redactor };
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
