// PR #10 (A4-P2-1 / A4-P2-2): the USDC opt-in goes through the ordinary payment pipeline
// (asset_optin intent → policy → journal → GuardedSigner → signed bytes persisted → submitter →
// evidence). Mocks only: MockSigningBackend (ephemeral test key), MockSubmitter, MockChainParams,
// a mock readiness. No network, no wallet file, no sleeps (deterministic barriers).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { Address } from "@algorandfoundation/algokit-utils/common";
import { decodeTransaction, encodeTransactionRaw, Transaction } from "@algorandfoundation/algokit-utils/transact";
import { Redactor, stderrLogger } from "../src/log.ts";
import {
  buildOptInIntent,
  buildOptInPlan,
  buildPaymentGroup,
  GuardedSigner,
  intentHash,
  MockSigningBackend,
  OPTIN_PROVIDER_URL,
  PaymentAuthority,
  PaymentCoordinator,
  type PaymentIntent,
  PaymentIntent as PaymentIntentSchema,
  PaymentJournal,
  type PaymentPlan,
  planHash,
  type SignedPayment,
  type SignerError,
  type SigningBackend,
  type SigningRequest,
  StaticPolicySource,
  staticViolations,
  validateOptInPlan,
} from "../src/payments/index.ts";
import { optInOnlyPolicy, runUsdcOptIn } from "../src/payments/live/optin-run.ts";
import type { Readiness } from "../src/payments/live/usdc-account.ts";
import { ROOT, tempHome } from "./helpers.ts";
import {
  ANCHOR_ROUND,
  MockChainParams,
  MockSubmitter,
  makeCoordinator,
  NETWORK,
  NOW,
  PAYER,
  intent as paymentIntent,
  RECIPIENT,
} from "./payment-fixtures.ts";

const ASA = "10458941";
const MAINNET_GH = "wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=";
const MAX_FEE = 2000n;
const quiet = { info() {}, warn() {} };
const notOptedIn = { check: async (): Promise<Readiness> => ({ status: "not_ready", reasons: ["not_opted_in_usdc"] }) };
const optIntent = (over: Partial<PaymentIntent> = {}) => ({
  ...buildOptInIntent({ account: PAYER, network: NETWORK, asaId: ASA, attempt: 1, nowSec: NOW, ttlSec: 300 }),
  ...over,
});
const planOf = (i = optIntent(), view = new MockChainParams().current) => buildOptInPlan(i, view, NOW, MAX_FEE);
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
/** A plan whose single transaction is replaced by `mut(original)` (txId recomputed: a coherent forgery). */
function forged(mut: (t: Transaction) => Transaction, i = optIntent()): PaymentPlan {
  const p = planOf(i);
  const t = mut(decodeTransaction(new Uint8Array(Buffer.from(p.groupB64[0], "base64"))));
  return { ...p, groupB64: [b64(encodeTransactionRaw(t))], txId: t.txId() };
}
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return "NO_ERROR";
};

function run(home: string, over: Partial<Parameters<typeof runUsdcOptIn>[0]> = {}) {
  return runUsdcOptIn({
    account: PAYER,
    journalHome: home,
    backend: new MockSigningBackend(),
    chain: new MockChainParams(),
    readiness: notOptedIn,
    submitter: new MockSubmitter(),
    nowSec: () => NOW,
    log: quiet,
    ...over,
  });
}
const journalOf = async (home: string) => (await new PaymentJournal(home, OPTIN_PROVIDER_URL).read()).payments;

/** Coordinator bound to the opt-in pseudo provider, for pipeline-level assertions. */
function optCoordinator(home: string, backend: SigningBackend | null, policy = optInOnlyPolicy(MAX_FEE), submitter = new MockSubmitter()) {
  const redactor = new Redactor();
  const src = new StaticPolicySource(policy);
  const authority = new PaymentAuthority();
  const coordinator = new PaymentCoordinator({
    journal: new PaymentJournal(home, OPTIN_PROVIDER_URL),
    policy: src,
    authority,
    signer: new GuardedSigner(backend, src, authority.verifier(), () => NOW),
    submitter,
    binding: { providerUrl: OPTIN_PROVIDER_URL, network: NETWORK, payer: PAYER },
    sessionId: "s",
    nowSec: () => NOW,
    log: stderrLogger(redactor, () => {}),
    redactor,
    chain: new MockChainParams(),
  });
  return { coordinator, authority, src, submitter };
}

describe("PR #10 asset_optin: schema, policy branch and byte validator", () => {
  test("valid opt-in plan: 0-amount self axfer of 10458941 on TestNet, within the intent expiry", () => {
    const i = optIntent();
    const p = planOf(i);
    const t = decodeTransaction(new Uint8Array(Buffer.from(p.groupB64[0], "base64")));
    assert.equal(t.sender.toString(), PAYER);
    assert.equal(t.assetTransfer?.receiver.toString(), PAYER);
    assert.equal(t.assetTransfer?.amount, 0n);
    assert.equal(t.assetTransfer?.assetId, 10458941n);
    assert.equal(b64(t.genesisHash as Uint8Array), "SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=");
    assert.equal(t.genesisId, "testnet-v1.0");
    assert.equal(t.firstValid, ANCHOR_ROUND);
    assert.ok(t.lastValid <= ANCHOR_ROUND + 60n, "lastValid bounded by the intent expiry");
    assert.equal(validateOptInPlan(p, i, NOW, MAX_FEE).txId, p.txId);
    assert.deepEqual(staticViolations(optInOnlyPolicy(), i), []);
  });

  test("wrong network / genesis and MainNet are refused (view, bytes and intent)", () => {
    const view = new MockChainParams().current;
    assert.equal(
      code(() => planOf(optIntent(), { ...view, genesisHashB64: MAINNET_GH, genesisId: "mainnet-v1.0" })),
      "TXN_WRONG_NETWORK",
    );
    assert.equal(
      code(() => planOf(optIntent(), { ...view, genesisId: "betanet-v1.0" })),
      "TXN_WRONG_NETWORK",
    );
    const gh = (h: string, id: string) =>
      forged((t) => new Transaction({ ...t, genesisHash: new Uint8Array(Buffer.from(h, "base64")), genesisId: id }));
    assert.equal(
      code(() => validateOptInPlan(gh(MAINNET_GH, "mainnet-v1.0"), optIntent(), NOW, MAX_FEE)),
      "TXN_WRONG_NETWORK",
    );
    assert.equal(
      code(() => validateOptInPlan(gh(MAINNET_GH, "testnet-v1.0"), optIntent(), NOW, MAX_FEE)),
      "TXN_WRONG_NETWORK",
    );
    assert.equal(
      code(() =>
        validateOptInPlan(
          forged((t) => new Transaction({ ...t, genesisId: "x" })),
          optIntent(),
          NOW,
          MAX_FEE,
        ),
      ),
      "TXN_WRONG_NETWORK",
    );
    const mainnet = optIntent({ network: "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k" });
    assert.ok(staticViolations(optInOnlyPolicy(), mainnet).length > 0, "policy denies MainNet");
    assert.equal(
      code(() => planOf(mainnet)),
      "TXN_UNSUPPORTED_NETWORK",
    );
  });

  test("wrong asset id: policy, builder and byte validator", () => {
    const other = optIntent({ asset: { asaId: "31566704" } });
    assert.ok(staticViolations(optInOnlyPolicy(), other).includes("OPTIN_NOT_ALLOWED"));
    assert.equal(
      code(() => planOf(other)),
      "TXN_WRONG_ASSET",
    );
    const bytes = forged((t) => new Transaction({ ...t, assetTransfer: { ...t.assetTransfer!, assetId: 31566704n } }));
    assert.equal(
      code(() => validateOptInPlan(bytes, optIntent(), NOW, MAX_FEE)),
      "TXN_WRONG_ASSET",
    );
  });

  test("wrong account: sender or receiver other than the account; schema refuses receiver ≠ payer", () => {
    const r = forged((t) => new Transaction({ ...t, assetTransfer: { ...t.assetTransfer!, receiver: Address.fromString(RECIPIENT) } }));
    assert.equal(
      code(() => validateOptInPlan(r, optIntent(), NOW, MAX_FEE)),
      "TXN_WRONG_RECEIVER",
    );
    const s = forged((t) => new Transaction({ ...t, sender: Address.fromString(RECIPIENT) }));
    assert.equal(
      code(() => validateOptInPlan(s, optIntent(), NOW, MAX_FEE)),
      "TXN_WRONG_SENDER",
    );
    assert.equal(PaymentIntentSchema.safeParse(optIntent({ recipient: RECIPIENT })).success, false);
    // a forged (unparsed) object with receiver ≠ payer is refused by policy and builder too
    const bad = { ...optIntent(), recipient: RECIPIENT } as PaymentIntent;
    assert.ok(staticViolations(optInOnlyPolicy(), bad).includes("OPTIN_INVALID"));
    assert.equal(
      code(() => planOf(bad)),
      "TXN_WRONG_RECEIVER",
    );
  });

  test("non-zero amount: impossible through schema, policy and bytes; payments still require > 0", () => {
    assert.equal(PaymentIntentSchema.safeParse(optIntent({ amount: "1" })).success, false);
    const bad = { ...optIntent(), amount: "1" } as PaymentIntent;
    assert.ok(staticViolations(optInOnlyPolicy(), bad).includes("OPTIN_INVALID"));
    assert.equal(
      code(() => planOf(bad)),
      "TXN_WRONG_AMOUNT",
    );
    const bytes = forged((t) => new Transaction({ ...t, assetTransfer: { ...t.assetTransfer!, amount: 1n } }));
    assert.equal(
      code(() => validateOptInPlan(bytes, optIntent(), NOW, MAX_FEE)),
      "TXN_WRONG_AMOUNT",
    );
    assert.equal(PaymentIntentSchema.safeParse(paymentIntent({ amount: "0" })).success, false, "a payment of 0 stays invalid");
    // the kinds never cross: the payment builder refuses an opt-in and vice versa
    assert.equal(
      code(() => buildPaymentGroup(optIntent(), new MockChainParams().current, NOW)),
      "TXN_WRONG_TYPE",
    );
    assert.equal(
      code(() => planOf(paymentIntent())),
      "TXN_WRONG_TYPE",
    );
    // a policy with generous payment limits but no assetOptIn grants nothing
    const { assetOptIn: _, ...noOptIn } = optInOnlyPolicy();
    assert.deepEqual(staticViolations({ ...noOptIn, maxPerTx: "999999" }, optIntent()), ["OPTIN_NOT_ALLOWED"]);
  });

  test("close-to, clawback and rekey are refused", () => {
    const at = (x: object) => forged((t) => new Transaction({ ...t, assetTransfer: { ...t.assetTransfer!, ...x } }));
    assert.equal(
      code(() => validateOptInPlan(at({ closeRemainderTo: Address.fromString(RECIPIENT) }), optIntent(), NOW, MAX_FEE)),
      "TXN_FORBIDDEN_FIELD",
    );
    assert.equal(
      code(() => validateOptInPlan(at({ assetSender: Address.fromString(RECIPIENT) }), optIntent(), NOW, MAX_FEE)),
      "TXN_FORBIDDEN_FIELD",
    );
    const rk = forged((t) => new Transaction({ ...t, rekeyTo: Address.fromString(RECIPIENT) }));
    assert.equal(
      code(() => validateOptInPlan(rk, optIntent(), NOW, MAX_FEE)),
      "TXN_FORBIDDEN_FIELD",
    );
  });

  test("excessive fee: builder and validator enforce the policy ceiling; validity beyond expiry refused", () => {
    const view = new MockChainParams().current;
    assert.equal(
      code(() => planOf(optIntent(), { ...view, minFee: MAX_FEE + 1n })),
      "TXN_FEE_TOO_HIGH",
    );
    const fee = forged((t) => new Transaction({ ...t, fee: MAX_FEE + 1n }));
    assert.equal(
      code(() => validateOptInPlan(fee, optIntent(), NOW, MAX_FEE)),
      "TXN_FEE_TOO_HIGH",
    );
    const p = planOf();
    assert.equal(
      code(() => validateOptInPlan(p, optIntent(), NOW, 999n)),
      "TXN_FEE_TOO_HIGH",
      "a lower policy cap refuses the same bytes",
    );
    const late = forged((t) => new Transaction({ ...t, lastValid: t.firstValid + 500n }));
    assert.equal(
      code(() => validateOptInPlan({ ...late, lastValid: (ANCHOR_ROUND + 500n).toString() }, optIntent(), NOW, MAX_FEE)),
      "TXN_LAST_VALID_AFTER_EXPIRY",
    );
    assert.equal(
      code(() => validateOptInPlan(p, optIntent(), optIntent().expiresAt, MAX_FEE)),
      "TXN_INTENT_EXPIRED",
    );
  });
});

describe("PR #10 asset_optin through GuardedSigner", () => {
  test("modified bytes after authorization → TXN_ALTERED; invalid authorization → SIGNER_UNAUTHORIZED; backend never called", async () => {
    const backend = new MockSigningBackend();
    const policy = new StaticPolicySource(optInOnlyPolicy(MAX_FEE));
    const authority = new PaymentAuthority();
    const signer = new GuardedSigner(backend, policy, authority.verifier(), () => NOW);
    const i = optIntent();
    const plan = planOf(i);
    const policyHash = (await import("../src/payments/policy.ts")).policyHash(optInOnlyPolicy(MAX_FEE));
    const auth = authority.issue({
      paymentId: i.paymentId,
      intentHash: intentHash(i),
      policyHash,
      txnHash: planHash(plan),
      decidedAt: NOW,
      expiresAt: NOW + 60,
    });
    const altered = forged((t) => new Transaction({ ...t, assetTransfer: { ...t.assetTransfer!, amount: 5n } }), i);
    await assert.rejects(signer.sign(i, altered, auth), (e: SignerError) => e.code === "TXN_ALTERED");
    const { mac: _mac, ...unsigned } = auth;
    const foreign = new PaymentAuthority().issue(unsigned);
    await assert.rejects(signer.sign(i, plan, foreign), (e: SignerError) => e.code === "SIGNER_UNAUTHORIZED");
    await assert.rejects(
      signer.sign(i, plan, { ...auth, txnHash: planHash(altered) }),
      (e: SignerError) => e.code === "SIGNER_UNAUTHORIZED",
    );
    assert.equal(backend.calls.length, 0);
    const ok = await signer.sign(i, plan, auth); // the authorized bytes do sign (ephemeral test key)
    assert.equal(ok.txId, plan.txId);
    assert.equal(backend.produced.length, 1);
  });

  test("the payment coordinator refuses an opt-in intent; a policy without assetOptIn denies it", async () => {
    const pay = makeCoordinator({ home: tempHome() });
    await assert.rejects(pay.coordinator.pay(optIntent()), (e: { code: string }) => e.code === "INTENT_PROVIDER_MISMATCH");
    const { assetOptIn: _, ...noOptIn } = optInOnlyPolicy();
    const backend = new MockSigningBackend();
    const c = optCoordinator(tempHome(), backend, noOptIn);
    await assert.rejects(
      c.coordinator.pay(optIntent()),
      (e: { code: string; message: string }) => e.code === "POLICY_DENIED" && /OPTIN_NOT_ALLOWED/.test(e.message),
    );
    assert.equal(backend.calls.length, 0);
  });
});

describe("PR #10 opt-in runner: journal, never re-sign, recovery", () => {
  test("valid opt-in: exactly one signature, one submission, one confirmed record; re-run is a no-op", async () => {
    const home = tempHome();
    const backend = new MockSigningBackend();
    const submitter = new MockSubmitter();
    const out = await run(home, { backend, submitter });
    assert.equal(out.kind, "confirmed");
    assert.equal(backend.produced.length, 1);
    assert.equal(submitter.submits.length, 1);
    const again = await run(home, { backend, submitter });
    assert.deepEqual(again, { kind: "confirmed", txId: (out as { txId: string }).txId, recovered: true });
    assert.equal(backend.produced.length, 1, "never signed again");
    assert.equal(submitter.submits.length, 1);
    const recs = await journalOf(home);
    assert.equal(recs.length, 1);
    assert.equal(recs[0].state, "confirmed");
    assert.equal(recs[0].intent.purpose, "asset_optin");
  });

  test("signing outcome unknown → claim retained (outcome_unknown), re-run and restart do not re-sign", async () => {
    const home = tempHome();
    const backend = new MockSigningBackend();
    backend.failAfterSigning = new Error("lost response");
    const out = await run(home, { backend });
    assert.equal(out.kind, "unknown");
    assert.equal((out as { reason: string }).reason, "SIGNING_OUTCOME_UNKNOWN");
    const [rec] = await journalOf(home);
    assert.equal(rec.state, "authorized");
    assert.equal(rec.signingClaim?.status, "outcome_unknown");
    // re-run in this process, then a "restarted" runner with a fresh backend: no new signature
    const fresh = new MockSigningBackend();
    for (const b of [backend, fresh]) {
      b.failAfterSigning = null;
      const r = await run(home, { backend: b });
      assert.equal(r.kind, "unknown");
      assert.equal((r as { reason: string }).reason, "SIGNING_CLAIM_UNRESOLVED");
    }
    assert.equal(backend.produced.length, 1);
    assert.equal(fresh.calls.length, 0);
    assert.equal((await journalOf(home)).length, 1, "no second attempt was created");
  });

  test("submission response lost → unknown; recovery (new runner, fresh backend) resubmits the SAME bytes", async () => {
    const home = tempHome();
    const backend = new MockSigningBackend();
    const sent: string[] = [];
    const s1 = new MockSubmitter();
    s1.queue.push(async (req) => {
      sent.push(req.signedTxnB64);
      throw new Error("connection reset");
    });
    const out = await run(home, { backend, submitter: s1 });
    assert.equal(out.kind, "unknown");
    assert.equal((await journalOf(home))[0].state, "unknown");
    // restart: new runner, new authority, a backend that would fail the test if called
    const never = new MockSigningBackend();
    never.fail = new Error("must not be called");
    const s2 = new MockSubmitter();
    const orig = s2.submit.bind(s2);
    s2.submit = async (req) => {
      sent.push(req.signedTxnB64);
      return orig(req);
    };
    const rec = await run(home, { backend: never, submitter: s2 });
    assert.equal(rec.kind, "confirmed");
    assert.equal((rec as { recovered: boolean }).recovered, true);
    assert.equal(never.calls.length, 0);
    assert.equal(backend.produced.length, 1);
    assert.equal(sent.length, 2);
    assert.equal(sent[0], sent[1], "identical signed bytes resubmitted");
    assert.equal(s2.lookups.length, 1, "recovery looks up the txId first");
  });

  test("concurrent duplicate opt-in requests → exactly one signature (deterministic barrier)", async () => {
    const home = tempHome();
    const inner = new MockSigningBackend();
    let release!: () => void;
    const gate = new Promise<void>((ok) => {
      release = ok;
    });
    let entered!: () => void;
    const inSigner = new Promise<void>((ok) => {
      entered = ok;
    });
    const gated: SigningBackend = {
      id: "gated-mock",
      async sign(req: SigningRequest): Promise<SignedPayment> {
        entered();
        await gate;
        return inner.sign(req);
      },
    };
    const submitter = new MockSubmitter();
    const first = run(home, { backend: gated, submitter });
    await inSigner; // the first runner holds the signing claim and is inside the backend
    const second = await run(home, { backend: gated, submitter });
    assert.equal(second.kind, "unknown", "the duplicate is refused while the claim is held");
    release();
    const one = await first;
    assert.equal(one.kind, "confirmed");
    assert.equal(inner.produced.length, 1);
    assert.equal(submitter.submits.length, 1);
    const recs = await journalOf(home);
    assert.equal(recs.length, 1);
    assert.equal(recs.filter((r) => r.state === "confirmed").length, 1);
  });

  test("a refused build (fee above the policy cap) signs nothing; the next run completes the same attempt", async () => {
    const home = tempHome();
    const backend = new MockSigningBackend();
    const view = new MockChainParams();
    view.current = { ...view.current, minFee: MAX_FEE + 1n };
    const a = await run(home, { backend, chain: view, maxFee: MAX_FEE });
    assert.deepEqual(a, { kind: "refused", reason: "TXN_FEE_TOO_HIGH" });
    assert.equal(backend.calls.length, 0);
    const b = await run(home, { backend });
    assert.equal(b.kind, "confirmed");
    assert.equal(backend.produced.length, 1);
    assert.equal((await journalOf(home)).length, 1);
  });

  test("no direct signMessage in the opt-in runner or CLI", () => {
    for (const f of ["apps/rental-mcp/src/payments/live/optin-run.ts", "apps/rental-mcp/src/cli/usdc-optin.ts"]) {
      const src = readFileSync(`${ROOT}/${f}`, "utf8");
      assert.doesNotMatch(src, /\.signMessage\(/, f);
      assert.doesNotMatch(src, /algorandSigningMessage|encodeSignedTransaction/, f);
    }
  });
});
