// Task 005.4: Algorand transaction construction and byte-level validation. Real SDK encoding and
// decoding (@algorandfoundation/algokit-utils/transact); mock signer only; no network, no keys.
import assert from "node:assert/strict";
import { createPrivateKey, sign as cryptoSign, randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { Address, decodeMsgpack, encodeMsgpack } from "@algorandfoundation/algokit-utils/common";
import {
  decodeSignedTransaction,
  decodeTransaction,
  encodeSignedTransaction,
  encodeTransactionRaw,
  groupTransactions,
  Transaction,
  TransactionType,
} from "@algorandfoundation/algokit-utils/transact";
import {
  algorandSigningMessage,
  buildPaymentGroup,
  checkSignedPayment,
  ephemeralTestSeed,
  FEE_PAYER_NOTE,
  GuardedSigner,
  intentHash,
  leaseFor,
  MAX_ROUND_SEC,
  MAX_TXN_LIFETIME_ROUNDS,
  MockSigningBackend,
  maxLastValid,
  PAYMENT_NOTE,
  PaymentAuthority,
  PaymentError,
  type PaymentIntent,
  type PaymentPlan,
  planHash,
  policyHash,
  SignerError,
  StaticPolicySource,
  TxnError,
  testAddressOf,
  U64_MAX,
  validatePaymentGroup,
  verifyAlgorandSignature,
} from "../src/payments/index.ts";
import { tempHome } from "./helpers.ts";

/** TEST ONLY: Ed25519 signature with an ephemeral seed (never persisted). */
const edSign = (seed: Buffer, msg: Buffer) =>
  new Uint8Array(
    cryptoSign(
      null,
      msg,
      createPrivateKey({
        key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
        format: "der",
        type: "pkcs8",
      }),
    ),
  );

import {
  ANCHOR_ROUND,
  ASA,
  FEE_PAYER,
  intent,
  MockChainParams,
  MockSubmitter,
  makeCoordinator,
  NETWORK,
  NOW,
  OTHER,
  PAYER,
  planFor,
  policy,
  RECIPIENT,
  TESTNET_GENESIS_B64,
} from "./payment-fixtures.ts";

const MAINNET_GENESIS_B64 = "wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=";
const txnErr = (code: string) => (e: unknown) => e instanceof TxnError && e.code === code;
const payErr = (code: string) => (e: unknown) => e instanceof PaymentError && e.code === code;
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const dec = (s: string) => decodeTransaction(new Uint8Array(Buffer.from(s, "base64")));

/**
 * Attacker-style forgery: decode the plan, mutate one transaction, re-group so the group id is
 * consistent, re-encode, and recompute ALL plan metadata from the forged bytes. This isolates the
 * field check under test (nothing else is inconsistent).
 */
function forge(plan: PaymentPlan, which: "payment" | "feePayer", mutate: (t: Transaction) => Transaction): PaymentPlan {
  const txns = plan.groupB64.map(dec);
  const idx = which === "payment" ? plan.paymentIndex : 0;
  txns[idx] = mutate(txns[idx]);
  const regrouped = txns.length > 1 ? groupTransactions(txns.map((t) => new Transaction({ ...t, group: undefined }))) : txns;
  const p = regrouped[plan.paymentIndex];
  return {
    ...plan,
    groupB64: regrouped.map((t) => b64(encodeTransactionRaw(t))),
    txId: p.txId(),
    groupIdB64: p.group ? b64(p.group) : null,
    firstValid: p.firstValid.toString(),
    lastValid: p.lastValid.toString(),
  };
}
const with_ = (t: Transaction, over: Partial<Transaction>) => new Transaction({ ...t, ...over });

describe("Task 005.4: transaction construction", () => {
  test("valid USDC transfer: the exact x402 sponsored group, decoded with the SDK", () => {
    const i = intent();
    const plan = planFor(i);
    assert.equal(plan.groupB64.length, 2);
    assert.equal(plan.paymentIndex, 1);
    const [fee, pay] = plan.groupB64.map(dec);
    // payment: USDC axfer payer → recipient, exact integer amount, fee 0 (sponsored, as in Phase 0)
    assert.equal(pay.type, TransactionType.AssetTransfer);
    assert.equal(pay.sender.toString(), PAYER);
    assert.equal(pay.assetTransfer?.receiver.toString(), RECIPIENT);
    assert.equal(pay.assetTransfer?.assetId, 10458941n);
    assert.equal(pay.assetTransfer?.amount, 50000n);
    assert.equal(pay.fee ?? 0n, 0n);
    assert.equal(b64(pay.genesisHash as Uint8Array), TESTNET_GENESIS_B64);
    assert.equal(pay.genesisId, "testnet-v1.0");
    assert.equal(pay.firstValid, ANCHOR_ROUND);
    assert.equal(pay.lastValid, maxLastValid(i, { round: ANCHOR_ROUND, timeSec: NOW - 2 }));
    assert.ok(pay.lastValid - pay.firstValid <= MAX_TXN_LIFETIME_ROUNDS);
    assert.equal(b64(pay.lease as Uint8Array), b64(leaseFor(i)), "lease bound to the intent hash");
    assert.equal(new TextDecoder().decode(pay.note), PAYMENT_NOTE, "fixed, non-sensitive note");
    assert.ok(!new TextDecoder().decode(pay.note).includes(i.paymentId));
    assert.equal(pay.rekeyTo, undefined);
    assert.equal(pay.assetTransfer?.closeRemainderTo, undefined);
    assert.equal(pay.assetTransfer?.assetSender, undefined);
    // fee payer: 0-ALGO self-payment paying the whole group fee (2 × minFee, like Phase 0's 2000)
    assert.equal(fee.type, TransactionType.Payment);
    assert.equal(fee.sender.toString(), FEE_PAYER);
    assert.equal(fee.payment?.receiver.toString(), FEE_PAYER);
    assert.equal(fee.payment?.amount ?? 0n, 0n);
    assert.equal(fee.fee, 2000n);
    assert.equal(new TextDecoder().decode(fee.note), FEE_PAYER_NOTE);
    // group id and txId exactly as the SDK computes them
    assert.equal(b64(pay.group as Uint8Array), b64(fee.group as Uint8Array));
    assert.equal(plan.groupIdB64, b64(pay.group as Uint8Array));
    assert.equal(plan.txId, pay.txId());
    assert.deepEqual(validatePaymentGroup(plan, i, NOW).txId, plan.txId);
    // deterministic: same inputs → same bytes → same txId (idempotent recovery)
    assert.deepEqual(planFor(i), plan);
  });

  test("no fee payer: single axfer paid by the payer, only under an explicit fee ceiling", () => {
    const i = intent({ feePayer: undefined });
    const view = new MockChainParams().current;
    assert.throws(() => buildPaymentGroup(i, view, NOW), txnErr("TXN_FEE_TOO_HIGH"), "default ceiling is 0 µALGO");
    const plan = buildPaymentGroup(i, view, NOW, { maxPayerFee: 1000n });
    assert.equal(plan.groupB64.length, 1);
    const [pay] = plan.groupB64.map(dec);
    assert.equal(pay.fee, 1000n);
    assert.equal(pay.group, undefined);
    assert.equal(plan.groupIdB64, null);
  });

  test("integer precision and boundaries: u64 max exact, beyond u64 refused, no float anywhere", () => {
    for (const amount of ["1", "9007199254740993", "18446744073709551615"]) {
      const i = intent({ amount });
      const pay = dec(planFor(i).groupB64[1]);
      assert.equal(pay.assetTransfer?.amount, BigInt(amount), `exact ${amount}`);
      assert.equal(pay.assetTransfer?.amount.toString(), amount);
    }
    assert.equal(BigInt("18446744073709551615"), U64_MAX);
    for (const amount of ["18446744073709551616", "99999999999999999999999"]) {
      assert.throws(() => planFor(intent({ amount })), txnErr("TXN_AMOUNT_OUT_OF_RANGE"));
    }
    // 2^53+1 would round to 2^53 through a Number: off-by-one must be caught
    const i = intent({ amount: "9007199254740993" });
    const off = forge(planFor(i), "payment", (t) =>
      with_(t, { assetTransfer: { ...(t.assetTransfer as NonNullable<Transaction["assetTransfer"]>), amount: 9007199254740992n } }),
    );
    assert.throws(() => validatePaymentGroup(off, i, NOW), txnErr("TXN_WRONG_AMOUNT"));
  });

  test("validity window: lastValid ≤ intent expiry bound; boundary exact; lifetime cap; too-short window refused", () => {
    const anchor = { round: ANCHOR_ROUND, timeSec: NOW - 2 };
    const i = intent({ expiresAt: NOW + 90 });
    const bound = maxLastValid(i, anchor);
    assert.equal(bound, ANCHOR_ROUND + BigInt(Math.floor((NOW + 90 - (NOW - 2)) / MAX_ROUND_SEC)));
    const plan = planFor(i);
    const atBound = forge(plan, "payment", (t) => with_(t, { lastValid: bound }));
    assert.doesNotThrow(() =>
      validatePaymentGroup(
        forge(atBound, "feePayer", (t) => with_(t, { lastValid: bound })),
        i,
        NOW,
      ),
    );
    const over = forge(
      forge(plan, "payment", (t) => with_(t, { lastValid: bound + 1n })),
      "feePayer",
      (t) => with_(t, { lastValid: bound + 1n }),
    );
    assert.throws(() => validatePaymentGroup(over, i, NOW), txnErr("TXN_LAST_VALID_AFTER_EXPIRY"));
    // long-lived intent: capped at the protocol lifetime
    const long = intent({ expiresAt: NOW + 100_000 });
    const lp = dec(planFor(long).groupB64[1]);
    assert.equal(lp.lastValid - lp.firstValid, MAX_TXN_LIFETIME_ROUNDS);
    // firstValid > lastValid, and lifetime > 1000 rounds
    const inverted = forge(
      forge(plan, "payment", (t) => with_(t, { lastValid: t.firstValid - 1n })),
      "feePayer",
      (t) => with_(t, { lastValid: t.firstValid - 1n }),
    );
    assert.throws(() => validatePaymentGroup(inverted, i, NOW), txnErr("TXN_VALIDITY_INVALID"));
    // anchor in the future / window too short
    const view = new MockChainParams().current;
    assert.throws(
      () => buildPaymentGroup(i, { ...view, anchor: { round: ANCHOR_ROUND, timeSec: NOW + 3600 } }, NOW),
      txnErr("TXN_ANCHOR_INVALID"),
    );
    assert.throws(
      () => buildPaymentGroup(intent({ expiresAt: NOW + 5 }), { ...view, anchor: { round: ANCHOR_ROUND, timeSec: NOW + 10 } }, NOW),
      txnErr("TXN_WINDOW_TOO_SHORT"),
    );
  });

  test("expired intent: refused at build and at validation", () => {
    const i = intent();
    const plan = planFor(i);
    assert.throws(() => buildPaymentGroup(i, new MockChainParams().current, i.expiresAt), txnErr("TXN_INTENT_EXPIRED"));
    assert.throws(() => validatePaymentGroup(plan, i, i.expiresAt), txnErr("TXN_INTENT_EXPIRED"));
    assert.throws(() => validatePaymentGroup(plan, i, i.expiresAt + 1), txnErr("TXN_INTENT_EXPIRED"));
  });
});

describe("Task 005.4: byte-level validation (forged transactions)", () => {
  const i = intent();
  const plan = planFor(i);
  const at = (t: Transaction) => t.assetTransfer as NonNullable<Transaction["assetTransfer"]>;
  const cases: [string, "payment" | "feePayer", (t: Transaction) => Transaction, string][] = [
    [
      "wrong genesis hash (MainNet)",
      "payment",
      (t) => with_(t, { genesisHash: new Uint8Array(Buffer.from(MAINNET_GENESIS_B64, "base64")) }),
      "TXN_WRONG_NETWORK",
    ],
    ["wrong genesis id", "payment", (t) => with_(t, { genesisId: "mainnet-v1.0" }), "TXN_WRONG_NETWORK"],
    ["wrong sender", "payment", (t) => with_(t, { sender: Address.fromString(OTHER) }), "TXN_WRONG_SENDER"],
    [
      "wrong receiver",
      "payment",
      (t) => with_(t, { assetTransfer: { ...at(t), receiver: Address.fromString(OTHER) } }),
      "TXN_WRONG_RECEIVER",
    ],
    ["wrong ASA", "payment", (t) => with_(t, { assetTransfer: { ...at(t), assetId: 31566704n } }), "TXN_WRONG_ASSET"],
    ["amount + 1", "payment", (t) => with_(t, { assetTransfer: { ...at(t), amount: 50001n } }), "TXN_WRONG_AMOUNT"],
    ["amount − 1", "payment", (t) => with_(t, { assetTransfer: { ...at(t), amount: 49999n } }), "TXN_WRONG_AMOUNT"],
    [
      "wrong type (ALGO payment)",
      "payment",
      (t) =>
        new Transaction({
          ...t,
          type: TransactionType.Payment,
          assetTransfer: undefined,
          payment: { receiver: at(t).receiver, amount: 50000n },
        }),
      "TXN_WRONG_TYPE",
    ],
    ["payer fee > 0 in a sponsored group", "payment", (t) => with_(t, { fee: 1n }), "TXN_FEE_TOO_HIGH"],
    ["fee payer fee above the cap", "feePayer", (t) => with_(t, { fee: 10_001n }), "TXN_FEE_TOO_HIGH"],
    ["rekeyTo", "payment", (t) => with_(t, { rekeyTo: Address.fromString(OTHER) }), "TXN_FORBIDDEN_FIELD"],
    [
      "asset close-out",
      "payment",
      (t) => with_(t, { assetTransfer: { ...at(t), closeRemainderTo: Address.fromString(OTHER) } }),
      "TXN_FORBIDDEN_FIELD",
    ],
    [
      "clawback assetSender",
      "payment",
      (t) => with_(t, { assetTransfer: { ...at(t), assetSender: Address.fromString(OTHER) } }),
      "TXN_FORBIDDEN_FIELD",
    ],
    ["lease altered", "payment", (t) => with_(t, { lease: new Uint8Array(32).fill(9) }), "TXN_BINDING_MISMATCH"],
    ["lease removed", "payment", (t) => with_(t, { lease: undefined }), "TXN_BINDING_MISMATCH"],
    ["note carries data", "payment", (t) => with_(t, { note: new TextEncoder().encode(`pay ${i.paymentId}`) }), "TXN_BINDING_MISMATCH"],
    [
      "fee payer moves ALGO",
      "feePayer",
      (t) => with_(t, { payment: { receiver: Address.fromString(OTHER), amount: 1n } }),
      "TXN_FEE_PAYER_INVALID",
    ],
    ["fee payer is the payer", "feePayer", (t) => with_(t, { sender: Address.fromString(PAYER) }), "TXN_FEE_PAYER_INVALID"],
    ["fee payer rekeys", "feePayer", (t) => with_(t, { rekeyTo: Address.fromString(OTHER) }), "TXN_FORBIDDEN_FIELD"],
  ];
  for (const [name, which, mutate, code] of cases) {
    test(`forged ${which}: ${name} → ${code}`, () => {
      const forged = forge(plan, which, mutate);
      assert.throws(() => validatePaymentGroup(forged, i, NOW), txnErr(code));
    });
  }

  test("payment-id / intent binding: a valid plan for another intent is refused (lease)", () => {
    const other = intent({ paymentId: "pay-000000777" });
    assert.notEqual(intentHash(other), intentHash(i));
    assert.throws(() => validatePaymentGroup(planFor(other), i, NOW), txnErr("TXN_BINDING_MISMATCH"));
  });

  test("group integrity: stale group id, missing member, reordered members, wrong shape", () => {
    const stale = { ...plan, groupB64: [plan.groupB64[0], b64(encodeTransactionRaw(with_(dec(plan.groupB64[1]), { fee: 0n })))] };
    assert.doesNotThrow(() => validatePaymentGroup(stale, i, NOW), "re-encoding identical bytes is fine");
    const payOnly = with_(dec(plan.groupB64[1]), {});
    const regroupedAlone = forge({ ...plan, groupB64: [plan.groupB64[1]], paymentIndex: 0 }, "payment", (t) => t);
    assert.throws(() => validatePaymentGroup(regroupedAlone, i, NOW), txnErr("TXN_GROUP_INVALID"));
    assert.throws(() => validatePaymentGroup({ ...plan, groupB64: [...plan.groupB64].reverse() }, i, NOW));
    assert.throws(() => validatePaymentGroup({ ...plan, paymentIndex: 0 }, i, NOW), txnErr("TXN_GROUP_INVALID"));
    // payment re-grouped with a different fee payer txn: group id no longer matches the stored fee txn
    const lonely = { ...plan, groupB64: [plan.groupB64[0], b64(encodeTransactionRaw(with_(payOnly, { group: new Uint8Array(32) })))] };
    assert.throws(() => validatePaymentGroup(lonely, i, NOW));
  });

  test("txId mismatch: plan metadata cannot lie about the bytes", () => {
    assert.throws(
      () => validatePaymentGroup({ ...plan, txId: `${plan.txId.slice(0, 51)}${plan.txId.endsWith("A") ? "B" : "A"}` }, i, NOW),
      txnErr("TXN_TXID_MISMATCH"),
    );
    assert.throws(() => validatePaymentGroup({ ...plan, lastValid: "1" }, i, NOW), txnErr("TXN_VALIDITY_INVALID"));
    assert.throws(() => validatePaymentGroup({ ...plan, groupIdB64: null }, i, NOW), txnErr("TXN_GROUP_INVALID"));
  });

  test("malformed transaction bytes", () => {
    const signed = b64(encodeSignedTransaction({ txn: dec(plan.groupB64[1]), sig: new Uint8Array(64) }));
    for (const bad of ["", "!!!!", "AAAA", b64(new Uint8Array([0x81, 0xa1, 0x78, 0x01])), plan.groupB64[1].slice(0, 40), signed]) {
      const p = { ...plan, groupB64: [plan.groupB64[0], bad] };
      assert.throws(
        () => validatePaymentGroup(p, i, NOW),
        (e: unknown) => e instanceof TxnError && ["TXN_MALFORMED", "TXN_WRONG_TYPE"].includes(e.code),
        `bad: ${bad.slice(0, 12)}`,
      );
    }
    // non-canonical base64 (whitespace) is refused before decoding
    assert.throws(
      () => validatePaymentGroup({ ...plan, groupB64: [plan.groupB64[0], ` ${plan.groupB64[1]}`] }, i, NOW),
      txnErr("TXN_MALFORMED"),
    );
  });

  test("field smuggling: the SDK silently drops unknown fields, so non-canonical bytes are refused", () => {
    const raw = new Uint8Array(Buffer.from(plan.groupB64[1], "base64"));
    const m = decodeMsgpack(raw) as Map<unknown, unknown>;
    for (const extra of [new Map([...m, ["zzz", 1]]), new Map([...m, ["fee", 0]])]) {
      const smuggled = encodeMsgpack(extra as never);
      // the SDK decodes it to the SAME transaction (same txId) — invisible without the byte check
      assert.equal(decodeTransaction(smuggled).txId(), plan.txId);
      const p = { ...plan, groupB64: [plan.groupB64[0], b64(smuggled)] };
      assert.throws(() => validatePaymentGroup(p, i, NOW), txnErr("TXN_NONCANONICAL"));
    }
  });

  test("every single-bit flip in either transaction is refused (metadata kept or recomputed by the attacker)", () => {
    const authority = new PaymentAuthority();
    const backend = new MockSigningBackend();
    const signer = new GuardedSigner(backend, new StaticPolicySource(policy()), authority.verifier(), () => NOW);
    const auth = authority.issue({
      paymentId: i.paymentId,
      intentHash: intentHash(i),
      policyHash: policyHash(policy()),
      txnHash: planHash(plan),
      decidedAt: NOW,
      expiresAt: i.expiresAt,
    });
    let flips = 0;
    for (let k = 0; k < plan.groupB64.length; k++) {
      const raw = Buffer.from(plan.groupB64[k], "base64");
      for (let pos = 0; pos < raw.length; pos++) {
        for (const bit of [0x01, 0x80]) {
          const f = Buffer.from(raw);
          f[pos] ^= bit;
          const groupB64 = plan.groupB64.map((g, j) => (j === k ? f.toString("base64") : g));
          flips++;
          // 1. with the original metadata: validation alone refuses
          assert.throws(() => validatePaymentGroup({ ...plan, groupB64 }, i, NOW), TxnError, `k=${k} pos=${pos}`);
          // 2. attacker recomputes metadata from the flipped bytes: the authorization still refuses
          let meta: PaymentPlan = { ...plan, groupB64 };
          try {
            const p = decodeTransaction(new Uint8Array(Buffer.from(groupB64[plan.paymentIndex], "base64")));
            meta = { ...meta, txId: p.txId(), firstValid: p.firstValid.toString(), lastValid: p.lastValid.toString() };
          } catch {}
          assert.notEqual(planHash(meta), planHash(plan));
        }
      }
    }
    assert.ok(flips > 900, `${flips} flips`);
    return assert
      .rejects(
        signer.sign(i, { ...plan, groupB64: [plan.groupB64[0], b64(Buffer.from(plan.groupB64[1], "base64").fill(1, 10, 11))] }, auth),
        (e: unknown) => e instanceof SignerError && e.code === "TXN_ALTERED",
      )
      .then(() => assert.equal(backend.calls.length, 0));
  });
});

describe("Task 005.4: guarded signing of the exact bytes", () => {
  const i = intent();
  const plan = planFor(i);
  const setup = () => {
    const authority = new PaymentAuthority();
    const backend = new MockSigningBackend();
    const signer = new GuardedSigner(backend, new StaticPolicySource(policy()), authority.verifier(), () => NOW);
    const auth = authority.issue({
      paymentId: i.paymentId,
      intentHash: intentHash(i),
      policyHash: policyHash(policy()),
      txnHash: planHash(plan),
      decidedAt: NOW,
      expiresAt: i.expiresAt,
    });
    return { backend, signer, auth };
  };
  const signErr = (code: string) => (e: unknown) => e instanceof SignerError && e.code === code;

  test("signs exactly the authorized bytes; output is a real msgpack SignedTransaction over them", async () => {
    const { signer, auth } = setup();
    const s = await signer.sign(i, plan, auth);
    const st = decodeSignedTransaction(new Uint8Array(Buffer.from(s.signedTxnB64, "base64")));
    assert.equal(b64(encodeTransactionRaw(st.txn)), plan.groupB64[1], "inner bytes identical");
    assert.equal(st.txn.txId(), plan.txId);
    assert.equal(s.txId, plan.txId);
    assert.equal(st.sig?.length, 64);
    assert.deepEqual(s.paymentGroupB64, [plan.groupB64[0], s.signedTxnB64], "x402 paymentGroup: fee payer unsigned + signed payment");
    assert.equal(s.paymentIndex, 1);
  });

  test("altered bytes after authorization: any different plan is refused before the backend is called", async () => {
    const { signer, auth, backend } = setup();
    const at = (t: Transaction) => t.assetTransfer as NonNullable<Transaction["assetTransfer"]>;
    for (const forged of [
      forge(plan, "payment", (t) => with_(t, { assetTransfer: { ...at(t), receiver: Address.fromString(OTHER) } })),
      forge(plan, "payment", (t) => with_(t, { lastValid: t.lastValid - 1n })), // still valid on its own!
      { ...plan, anchor: { ...plan.anchor, timeSec: plan.anchor.timeSec + 1 } },
    ]) {
      await assert.rejects(signer.sign(i, forged, auth), signErr("TXN_ALTERED"));
    }
    await assert.rejects(signer.sign(i, null, auth), signErr("TXN_ALTERED"));
    assert.equal(backend.calls.length, 0);
  });

  test("signer re-validates the bytes right before signing (authorized plan, but now invalid)", async () => {
    // a plan whose bytes break the rules, authorized anyway (e.g. a buggy planner): the guard refuses
    const bad = forge(plan, "payment", (t) => with_(t, { rekeyTo: Address.fromString(OTHER) }));
    const authority = new PaymentAuthority();
    const backend = new MockSigningBackend();
    const signer = new GuardedSigner(backend, new StaticPolicySource(policy()), authority.verifier(), () => NOW);
    const auth = authority.issue({
      paymentId: i.paymentId,
      intentHash: intentHash(i),
      policyHash: policyHash(policy()),
      txnHash: planHash(bad),
      decidedAt: NOW,
      expiresAt: i.expiresAt,
    });
    await assert.rejects(signer.sign(i, bad, auth), signErr("TXN_INVALID"));
    assert.equal(backend.calls.length, 0);
  });

  test("checkSignedPayment: other bytes, wrong txId, missing signature, rekeyed authorizer, malformed", () => {
    const t = dec(plan.groupB64[1]);
    const good = b64(encodeSignedTransaction({ txn: t, sig: edSign(ephemeralTestSeed(), algorandSigningMessage(t)) }));
    assert.deepEqual(checkSignedPayment(plan, good, plan.txId), { txId: plan.txId });
    const otherTxn = with_(t, { assetTransfer: { ...(t.assetTransfer as NonNullable<Transaction["assetTransfer"]>), amount: 1n } });
    const cases: [string, string, string][] = [
      ["signed other bytes", b64(encodeSignedTransaction({ txn: otherTxn, sig: new Uint8Array(64) })), "TXN_BINDING_MISMATCH"],
      ["no signature", b64(encodeSignedTransaction({ txn: t })), "TXN_SIGNATURE_INVALID"],
      [
        "rekeyed authorizer",
        b64(
          encodeSignedTransaction({
            txn: t,
            sig: edSign(ephemeralTestSeed(), algorandSigningMessage(t)),
            authAddress: Address.fromString(OTHER),
          }),
        ),
        "TXN_SIGNATURE_INVALID",
      ],
      ["unsigned bytes", plan.groupB64[1], "TXN_MALFORMED"],
      ["garbage", "AAAA", "TXN_MALFORMED"],
    ];
    for (const [name, s, code] of cases) assert.throws(() => checkSignedPayment(plan, s, plan.txId), txnErr(code), name);
    assert.throws(() => checkSignedPayment(plan, good, "WRONGTXID"), txnErr("TXN_TXID_MISMATCH"));
  });

  test('Task 005.4.1 (A2): only a real Ed25519 signature by the authorized payer over "TX" ‖ bytes passes', () => {
    const t = dec(plan.groupB64[1]);
    const msg = algorandSigningMessage(t);
    const other = randomBytes(32); // a second ephemeral key: a signer who is not the payer
    const bits = edSign(ephemeralTestSeed(), msg);
    const flipped = new Uint8Array(bits);
    flipped[10] ^= 1;
    const cases: [string, Uint8Array][] = [
      ["forged 64 bytes", new Uint8Array(64).fill(3)],
      ["all zero", new Uint8Array(64)],
      ["signed by a key that is not the payer", edSign(other, msg)],
      ["payer key, raw bytes without the TX prefix", edSign(ephemeralTestSeed(), Buffer.from(encodeTransactionRaw(t)))],
      ["payer key, a different transaction", edSign(ephemeralTestSeed(), algorandSigningMessage(dec(plan.groupB64[0])))],
      ["one bit flipped", flipped],
    ];
    for (const [name, sig] of cases) {
      const signed = b64(encodeSignedTransaction({ txn: t, sig }));
      assert.throws(() => checkSignedPayment(plan, signed, plan.txId), txnErr("TXN_SIGNATURE_INVALID"), name);
    }
    assert.ok(verifyAlgorandSignature(t, bits));
    assert.notEqual(testAddressOf(other), PAYER);
  });
});

describe("Task 005.4: journal binding and recovery with real transactions", () => {
  test("txId is journaled with the authorization (before signing) and equals the submitted txId; x402 group submitted", async () => {
    const home = tempHome();
    const sub = new MockSubmitter();
    const { coordinator, journal } = makeCoordinator({ home, submitter: sub });
    const st = await coordinator.pay(intent());
    assert.equal(st.state, "confirmed");
    const rec = (await journal.read()).payments[0];
    assert.ok(rec.transaction);
    assert.equal(rec.signature?.txId, rec.transaction?.txId);
    assert.equal(st.txId, rec.transaction?.txId);
    assert.deepEqual(sub.submits, [rec.transaction?.txId]);
    assert.equal(rec.signature?.paymentGroupB64.length, 2);
    assert.equal(rec.signature?.paymentGroupB64[0], rec.transaction?.groupB64[0]);
    assert.ok(rec.history.some((h) => h.note === `plan ${rec.transaction?.txId}`));
  });

  test("backend signs different bytes, or reports another txId → ambiguous (claim kept, txId known), never submitted", async () => {
    for (const misbehave of ["tamper", "txid"] as const) {
      const home = tempHome();
      const backend = new MockSigningBackend();
      if (misbehave === "tamper") {
        backend.tamper = (t) =>
          new Transaction({ ...t, assetTransfer: { ...(t.assetTransfer as NonNullable<Transaction["assetTransfer"]>), amount: 1n } });
      } else backend.reportTxId = "A".repeat(52);
      const c = makeCoordinator({ home, backend });
      await assert.rejects(c.coordinator.pay(intent()), payErr("SIGNING_OUTCOME_UNKNOWN"));
      const rec = (await c.journal.read()).payments[0];
      assert.equal(rec.signingClaim?.status, "outcome_unknown");
      assert.ok(rec.transaction?.txId, "the authorized txId is on record for chain evidence");
      assert.equal(rec.signature, null);
      assert.equal((c.submitter as MockSubmitter).submits.length, 0);
    }
  });

  test("an unbuildable transaction leaves nothing authorized (no claim, no state change)", async () => {
    const home = tempHome();
    const chain = new MockChainParams();
    chain.current = { ...chain.current, genesisHashB64: MAINNET_GENESIS_B64, genesisId: "mainnet-v1.0" };
    const c = makeCoordinator({ home, chain });
    await assert.rejects(c.coordinator.pay(intent()), payErr("TXN_WRONG_NETWORK"));
    chain.fail = new Error("algod down");
    await assert.rejects(c.coordinator.pay(intent()), payErr("CHAIN_UNAVAILABLE"));
    const rec = (await c.journal.read()).payments[0];
    assert.equal(rec.state, "proposed");
    assert.equal(rec.signingClaim, null);
    assert.equal(rec.transaction, null);
    assert.equal((c.backend as MockSigningBackend).calls.length, 0);
  });

  test("recovery after a lost response resubmits the original signed bytes and group; same txId; no re-sign", async () => {
    const home = tempHome();
    const sub = new MockSubmitter();
    sub.queue.push(async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    });
    const a = makeCoordinator({ home, submitter: sub });
    await assert.rejects(a.coordinator.pay(intent()), payErr("PAYMENT_UNKNOWN"));
    const before = (await a.journal.read()).payments[0];
    // restart with a DIFFERENT chain anchor: nothing is rebuilt for a signed payment
    const chain = new MockChainParams();
    chain.current = { ...chain.current, anchor: { round: ANCHOR_ROUND + 7n, timeSec: NOW } };
    const b = makeCoordinator({ home, submitter: sub, chain });
    assert.equal((await b.coordinator.pay(intent())).state, "confirmed");
    const after = (await b.journal.read()).payments[0];
    assert.equal(after.signature?.signedTxnB64, before.signature?.signedTxnB64);
    assert.deepEqual(after.signature?.paymentGroupB64, before.signature?.paymentGroupB64);
    assert.deepEqual(sub.submits, [before.transaction?.txId, before.transaction?.txId]);
    assert.equal(chain.calls, 0, "no chain params fetched: signed payments are never rebuilt");
    assert.equal((b.backend as MockSigningBackend).calls.length, 0);
  });

  test("a re-authorization of an unsigned payment rebuilds the plan and records the replaced txId", async () => {
    const { HookedPolicySource } = await import("./payment-fixtures.ts");
    const home = tempHome();
    const src = new HookedPolicySource(policy());
    src.hooks.set(2, {
      phase: "before",
      run: () => {
        src.current = policy({ maxPerTx: "90000" });
      },
    });
    const chain = new MockChainParams();
    const c = makeCoordinator({ home, policySource: src, chain });
    await assert.rejects(c.coordinator.pay(intent()), payErr("POLICY_CHANGED"));
    const first = (await c.journal.read()).payments[0].transaction?.txId;
    chain.current = { ...chain.current, anchor: { round: ANCHOR_ROUND + 3n, timeSec: NOW - 1 } };
    assert.equal((await c.coordinator.pay(intent())).state, "confirmed");
    const rec = (await c.journal.read()).payments[0];
    assert.notEqual(rec.transaction?.txId, first);
    assert.ok(rec.history.some((h) => h.note?.includes(`replaces unsigned plan ${first}`)));
    assert.equal((c.backend as MockSigningBackend).produced.length, 1);
  });

  test("fixtures are random-derived TestNet addresses and the TestNet USDC ASA", () => {
    assert.equal(ASA, "10458941");
    assert.equal(NETWORK, "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe");
    assert.equal(TESTNET_GENESIS_B64.slice(0, 32), NETWORK.split(":")[1], "CAIP-2 reference = genesis hash prefix");
    const x: PaymentIntent = intent();
    assert.equal(x.feePayer, FEE_PAYER);
  });
});
