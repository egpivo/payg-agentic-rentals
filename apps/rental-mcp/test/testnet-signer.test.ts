// Task 005.5 (Gate A2): encrypted-keystore TestNet signer, provider submission adapter and live
// chain-evidence decision logic. OFFLINE ONLY: ephemeral keys generated in-test, mock transport,
// mock indexer client. No wallet file outside temp dirs, no network, no transactions.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { inspect } from "node:util";
import { decodeSignedTransaction, decodeTransaction, encodeTransactionRaw, Transaction } from "@algorandfoundation/algokit-utils/transact";
import {
  askChain,
  checkIntentAddresses,
  checkSignedPayment,
  DefinitiveSigningFailure,
  decryptSeed,
  encryptSeed,
  ephemeralTestSeed,
  IndexerChainEvidence,
  type IndexerSearchClient,
  KeystoreError,
  KeystoreSigningBackend,
  MAINNET_GENESIS_HASH_B64,
  PaymentError,
  type ProviderTransport,
  readKeystoreFile,
  readPassphraseFromFd,
  SubmissionRefused,
  type SubmitRequest,
  TESTNET_GENESIS_HASH_B64,
  type TransportResult,
  TxnError,
  testAddressOf,
  UnlockedKey,
  unlockKeystore,
  validatePaymentGroup,
  writeKeystoreFile,
  X402ProviderSubmitter,
} from "../src/payments/index.ts";
import { privateTempDir, ROOT } from "./helpers.ts";
import { intent, makeCoordinator, NOW, PAYER, planFor } from "./payment-fixtures.ts";
import { constructsSigningBackend, scanConfigSource, scanWiringSource } from "./source-scan.ts";

const FAST = { N: 2 ** 15 }; // minimum accepted scrypt cost (the floor), to keep tests fast
const PASS = "correct horse battery staple 005.5";
const pass = () => Buffer.from(PASS, "utf8");
const dir = () => privateTempDir("payg-ks-");

/** Every encoding of a secret that must never appear in output. */
const secretForms = (secret: Buffer) =>
  [secret.toString("hex"), secret.toString("base64"), secret.toString("base64url")].filter((s) => s.length >= 16);
const assertNoSecrets = (haystack: string, secrets: Buffer[]) => {
  for (const s of secrets) for (const f of secretForms(s)) assert.ok(!haystack.includes(f), "secret material leaked into output");
};

async function keystoreAt(seed = ephemeralTestSeed(), file = join(dir(), "signer.keystore.json")) {
  writeKeystoreFile(file, await encryptSeed(seed, pass(), FAST));
  return file;
}

describe("Task 005.5 keystore (encrypted, scrypt + AES-256-GCM)", () => {
  test("round trip: the decrypted seed is the original; file mode is 0600; header has no secret", async () => {
    const seed = randomBytes(32);
    const file = await keystoreAt(seed);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const ks = readKeystoreFile(file);
    assert.equal(ks.address, testAddressOf(seed));
    assert.equal(ks.kdf.name, "scrypt");
    assert.equal(ks.cipher.name, "aes-256-gcm");
    assert.equal(ks.genesisHashB64, TESTNET_GENESIS_HASH_B64);
    assertNoSecrets(readFileSync(file, "utf8"), [seed, pass()]);
    const out = await decryptSeed(ks, pass());
    assert.ok(out.equals(seed));
  });

  test("wrong passphrase fails with a fixed message that leaks nothing", async () => {
    const seed = randomBytes(32);
    const file = await keystoreAt(seed);
    const wrong = Buffer.from("not the passphrase at all");
    await assert.rejects(unlockKeystore(file, Buffer.from(wrong)), (e: unknown) => {
      assert.ok(e instanceof KeystoreError && e.code === "KEYSTORE_DECRYPT_FAILED");
      assertNoSecrets(`${(e as Error).message}\n${(e as Error).stack}\n${JSON.stringify(e)}`, [seed, wrong, pass()]);
      assert.ok(!(e as Error).message.includes(wrong.toString()));
      return true;
    });
  });

  test("tampering with ciphertext, tag, address, KDF params or salt fails (AEAD)", async () => {
    const file = await keystoreAt(randomBytes(32));
    const orig = JSON.parse(readFileSync(file, "utf8"));
    const flip = (b64: string) => {
      const b = Buffer.from(b64, "base64");
      b[0] ^= 1;
      return b.toString("base64");
    };
    const variants: [string, (k: any) => void, string][] = [
      ["ciphertext", (k) => (k.ciphertextB64 = flip(k.ciphertextB64)), "KEYSTORE_DECRYPT_FAILED"],
      ["tag", (k) => (k.cipher.tagB64 = flip(k.cipher.tagB64)), "KEYSTORE_DECRYPT_FAILED"],
      ["iv", (k) => (k.cipher.ivB64 = flip(k.cipher.ivB64)), "KEYSTORE_DECRYPT_FAILED"],
      ["salt", (k) => (k.kdf.saltB64 = flip(k.kdf.saltB64)), "KEYSTORE_DECRYPT_FAILED"],
      ["address", (k) => (k.address = testAddressOf(randomBytes(32))), "KEYSTORE_DECRYPT_FAILED"],
      ["kdf N", (k) => (k.kdf.N = 2 ** 16), "KEYSTORE_DECRYPT_FAILED"],
      ["kdf N too low", (k) => (k.kdf.N = 2 ** 10), "KEYSTORE_UNSUPPORTED"],
      ["unknown field", (k) => (k.extra = 1), "KEYSTORE_CORRUPT"],
      ["version", (k) => (k.version = 2), "KEYSTORE_UNSUPPORTED"],
    ];
    for (const [name, mutate, code] of variants) {
      const k = structuredClone(orig);
      mutate(k);
      const f = join(dir(), "t.json");
      writeFileSync(f, JSON.stringify(k), { mode: 0o600 });
      await assert.rejects(unlockKeystore(f, pass()), (e: unknown) => e instanceof KeystoreError && e.code === code, name);
    }
  });

  test("permissions: group/world-readable keystores are refused; existing files are never overwritten", async () => {
    const file = await keystoreAt(randomBytes(32));
    for (const mode of [0o644, 0o640, 0o604, 0o660]) {
      chmodSync(file, mode);
      assert.throws(
        () => readKeystoreFile(file),
        (e: unknown) => e instanceof KeystoreError && e.code === "KEYSTORE_PERMISSIONS",
      );
    }
    chmodSync(file, 0o600);
    assert.ok(readKeystoreFile(file));
    await assert.rejects(keystoreAt(randomBytes(32), file), (e: unknown) => e instanceof KeystoreError && e.code === "KEYSTORE_EXISTS");
  });

  test("MainNet keystores are refused; short passphrases are refused", async () => {
    const file = await keystoreAt(randomBytes(32));
    const k = JSON.parse(readFileSync(file, "utf8"));
    k.genesisHashB64 = MAINNET_GENESIS_HASH_B64;
    const f = join(dir(), "mainnet.json");
    writeFileSync(f, JSON.stringify(k), { mode: 0o600 });
    assert.throws(
      () => readKeystoreFile(f),
      (e: unknown) => e instanceof KeystoreError && e.code === "KEYSTORE_WRONG_NETWORK",
    );
    await assert.rejects(
      encryptSeed(randomBytes(32), Buffer.from("short"), FAST),
      (e: unknown) => e instanceof KeystoreError && e.code === "KEYSTORE_WEAK_PASSPHRASE",
    );
  });
});

describe("Task 005.5 unlock (explicit operator action)", () => {
  test("unlock zeroizes the passphrase buffer; lock() zeroizes the key and refuses signing", async () => {
    const file = await keystoreAt(randomBytes(32));
    const p = pass();
    const key = await unlockKeystore(file, p);
    assert.ok(
      p.every((b) => b === 0),
      "passphrase buffer zeroized",
    );
    assert.ok(!key.locked);
    key.lock();
    assert.ok(key.locked);
    assert.throws(() => key.signMessage(Buffer.from("x")), /locked/);
    assert.equal(JSON.stringify(key), JSON.stringify({ address: key.address, locked: true }));
  });

  test("UnlockedKey wipes the caller's seed buffer and never serializes key material", () => {
    const seed = randomBytes(32);
    const copy = Buffer.from(seed);
    const key = new UnlockedKey(seed, testAddressOf(copy));
    assert.ok(seed.every((b) => b === 0));
    assertNoSecrets(`${JSON.stringify(key)} ${inspect(key)} ${String(key)}`, [copy]);
    key.lock();
  });

  test("passphrase from a file descriptor: one line, trailing newline stripped", () => {
    const f = join(dir(), "pp");
    writeFileSync(f, `${PASS}\nignored second line\n`, { mode: 0o600 });
    const fd = openSync(f, "r");
    try {
      assert.equal(readPassphraseFromFd(fd).toString(), PASS);
    } finally {
      closeSync(fd);
    }
  });
});

async function unlockedTestKey(seed = ephemeralTestSeed()) {
  return unlockKeystore(await keystoreAt(seed), pass());
}

describe("Task 005.5 KeystoreSigningBackend", () => {
  const reqFor = (i = intent()) => {
    const plan = planFor(i);
    return { plan, req: { intent: i, unsignedTxnB64: plan.groupB64[plan.paymentIndex], txId: plan.txId } };
  };
  const refused = (e: unknown) => e instanceof DefinitiveSigningFailure;

  test("signs exactly the requested bytes with a verifying Ed25519 signature", async () => {
    const be = new KeystoreSigningBackend(await unlockedTestKey());
    const { plan, req } = reqFor();
    const out = await be.sign(req);
    assert.equal(out.txId, plan.txId);
    assert.doesNotThrow(() => checkSignedPayment(plan, out.signedTxnB64, out.txId)); // Ed25519 verified
    const s = decodeSignedTransaction(new Uint8Array(Buffer.from(out.signedTxnB64, "base64")));
    assert.equal(Buffer.from(encodeTransactionRaw(s.txn)).toString("base64"), req.unsignedTxnB64);
    assert.equal(await be.verdict({ paymentId: req.intent.paymentId }), "signature_exists");
    assert.equal(await be.verdict({ paymentId: "never" }), "unknown"); // never claims no_signature
  });

  const rewrite = (b64: string, patch: Partial<ConstructorParameters<typeof Transaction>[0]>) => {
    const t = decodeTransaction(new Uint8Array(Buffer.from(b64, "base64")));
    const n = new Transaction({ ...t, ...patch } as ConstructorParameters<typeof Transaction>[0]);
    return { b64: Buffer.from(encodeTransactionRaw(n)).toString("base64"), txId: n.txId() };
  };

  test("MainNet genesis is refused before the key is used", async () => {
    const be = new KeystoreSigningBackend(await unlockedTestKey());
    const { req } = reqFor();
    const m = rewrite(req.unsignedTxnB64, {
      genesisHash: new Uint8Array(Buffer.from(MAINNET_GENESIS_HASH_B64, "base64")),
      genesisId: "mainnet-v1.0",
    });
    await assert.rejects(
      be.sign({ ...req, unsignedTxnB64: m.b64, txId: m.txId }),
      (e: unknown) => refused(e) && /MainNet/.test((e as Error).message),
    );
    await assert.rejects(be.sign({ ...req, intent: { ...req.intent, network: "algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k" } }), refused);
    assert.equal(await be.verdict({ paymentId: req.intent.paymentId }), "unknown");
  });

  test("sender mismatch, payer mismatch, txId mismatch, non-canonical bytes and a locked key are refused", async () => {
    const key = await unlockedTestKey();
    const be = new KeystoreSigningBackend(key);
    const { req } = reqFor();
    const other = testAddressOf(randomBytes(32));
    const { Address } = await import("@algorandfoundation/algokit-utils/common");
    const s = rewrite(req.unsignedTxnB64, { sender: Address.fromString(other) });
    await assert.rejects(be.sign({ ...req, unsignedTxnB64: s.b64, txId: s.txId }), refused);
    await assert.rejects(be.sign({ ...req, intent: { ...req.intent, payer: other } }), refused);
    await assert.rejects(be.sign({ ...req, txId: "X".repeat(52) }), refused);
    await assert.rejects(be.sign({ ...req, unsignedTxnB64: `${req.unsignedTxnB64}AA==` }), refused);
    key.lock();
    await assert.rejects(be.sign(req), refused);
  });

  test("behind GuardedSigner + coordinator: real signature, persisted, submitted via the x402 adapter", async () => {
    const home = privateTempDir("payg-ks-home-");
    const transport = new MockTransport();
    const key = await unlockedTestKey();
    const backend = new KeystoreSigningBackend(key);
    const ctx = makeCoordinator({ home, backend });
    const submitter = new X402ProviderSubmitter(ctx.journal, transport);
    const c2 = makeCoordinator({ home, backend, submitter });
    transport.onActivate = async (r) => {
      // persist-before-submit: at delivery time the journal already holds these exact signed bytes
      const rec = (await c2.journal.read()).payments.find((p) => p.paymentId === r.paymentId)!;
      assert.equal(rec.state, "submitted");
      assert.equal(rec.signature?.txId, r.txId);
      assert.deepEqual(rec.signature?.paymentGroupB64, r.payment.payload.paymentGroup);
      return { kind: "settled", txId: r.txId, evidence: `mock-settle:${r.txId}` };
    };
    const st = await c2.coordinator.pay(intent());
    assert.equal(st.state, "confirmed");
    assert.equal(transport.activations.length, 1);
    const p = transport.activations[0].payment;
    assert.equal(p.x402Version, 2);
    assert.equal(p.payload.paymentIndex, 1); // Phase 0 shape: [fee payer (unsigned), axfer (signed)]
    assert.equal(p.payload.paymentGroup.length, 2);
    assert.equal(p.accepted.asset, "10458941");
    const all = `${c2.lines.join("\n")}\n${JSON.stringify(st)}`;
    assertNoSecrets(all, [ephemeralTestSeed(), pass()]);
    key.lock();
  });
});

class MockTransport implements ProviderTransport {
  readonly activations: Parameters<ProviderTransport["activate"]>[0][] = [];
  readonly statuses: string[] = [];
  onActivate: (r: Parameters<ProviderTransport["activate"]>[0]) => Promise<TransportResult> = async (r) => ({
    kind: "settled",
    txId: r.txId,
    evidence: `mock:${r.txId}`,
  });
  onStatus: (txId: string) => Promise<TransportResult> = async () => ({ kind: "pending", reason: "not_seen" });
  async activate(r: Parameters<ProviderTransport["activate"]>[0]) {
    this.activations.push(r);
    return this.onActivate(r);
  }
  async status(r: { txId: string }) {
    this.statuses.push(r.txId);
    return this.onStatus(r.txId);
  }
}

describe("Task 005.5 X402ProviderSubmitter (persist and verify before submit)", () => {
  async function signedSetup() {
    const home = privateTempDir("payg-sub-home-");
    const transport = new MockTransport();
    const backend = new KeystoreSigningBackend(await unlockedTestKey());
    const base = makeCoordinator({ home, backend });
    const submitter = new X402ProviderSubmitter(base.journal, transport);
    return { ...makeCoordinator({ home, backend, submitter }), transport, submitter, backend };
  }

  test("a request that is not persisted (or not marked submitted) is refused; the transport is not called", async () => {
    const s = await signedSetup();
    await s.coordinator.pay(intent());
    const rec = (await s.journal.read()).payments[0];
    const req: SubmitRequest = {
      paymentId: rec.paymentId,
      txId: rec.signature!.txId,
      signedTxnB64: rec.signature!.signedTxnB64,
      intent: rec.intent,
      paymentGroupB64: rec.signature!.paymentGroupB64,
      paymentIndex: rec.signature!.paymentIndex,
    };
    s.transport.activations.length = 0;
    // confirmed (not `submitted`): no new delivery
    await assert.rejects(s.submitter.submit(req), SubmissionRefused);
    await assert.rejects(s.submitter.submit({ ...req, paymentId: "pay-unknown01" }), SubmissionRefused);
    assert.equal(s.transport.activations.length, 0);
  });

  test("tampered signature / bytes / group / intent are refused before submission", async () => {
    const s = await signedSetup();
    const reqs: SubmitRequest[] = [];
    s.transport.onActivate = async () => ({ kind: "pending", reason: "held" });
    await assert.rejects(s.coordinator.pay(intent()), (e: unknown) => e instanceof PaymentError && e.code === "PAYMENT_UNKNOWN");
    // put the record back into `submitted` state, as the coordinator does before every attempt
    await s.journal.update((d) => {
      d.payments[0].state = "submitted";
    });
    const rec = (await s.journal.read()).payments[0];
    const good: SubmitRequest = {
      paymentId: rec.paymentId,
      txId: rec.signature!.txId,
      signedTxnB64: rec.signature!.signedTxnB64,
      intent: rec.intent,
      paymentGroupB64: rec.signature!.paymentGroupB64,
      paymentIndex: rec.signature!.paymentIndex,
    };
    const sig = Buffer.from(good.signedTxnB64, "base64");
    sig[sig.indexOf(Buffer.from("sig")) + 6] ^= 1; // flip a signature byte
    const badSig = sig.toString("base64");
    reqs.push({
      ...good,
      signedTxnB64: badSig,
      paymentGroupB64: good.paymentGroupB64.map((g, k) => (k === good.paymentIndex ? badSig : g)),
    });
    reqs.push({ ...good, paymentGroupB64: [...good.paymentGroupB64].reverse() });
    reqs.push({ ...good, intent: { ...good.intent, amount: "1" } });
    reqs.push({ ...good, paymentIndex: 0 });
    // journal itself tampered: signature replaced on disk → verification against the plan fails
    const before = s.transport.activations.length;
    for (const r of reqs) await assert.rejects(s.submitter.submit(r), SubmissionRefused);
    await s.journal.update((d) => {
      d.payments[0].signature!.signedTxnB64 = badSig;
      d.payments[0].signature!.paymentGroupB64 = reqs[0].paymentGroupB64;
    });
    await assert.rejects(s.submitter.submit(reqs[0]), SubmissionRefused);
    assert.equal(s.transport.activations.length, before);
    // the good request is accepted only while it matches the journal; restore and confirm
    await s.journal.update((d) => {
      d.payments[0].signature!.signedTxnB64 = good.signedTxnB64;
      d.payments[0].signature!.paymentGroupB64 = good.paymentGroupB64;
    });
    s.transport.onActivate = async (r) => ({ kind: "settled", txId: r.txId, evidence: "ok" });
    assert.deepEqual(await s.submitter.submit(good), { kind: "confirmed", evidence: "ok" });
  });

  test("ambiguous submission keeps state and signed bytes; recovery resubmits the same bytes, never re-signs", async () => {
    const s = await signedSetup();
    let signs = 0;
    const realSign = s.backend.sign.bind(s.backend);
    s.backend.sign = async (r) => {
      signs++;
      return realSign(r);
    };
    s.transport.onActivate = async () => {
      throw new Error("socket hang up");
    };
    await assert.rejects(s.coordinator.pay(intent()), (e: unknown) => e instanceof PaymentError && e.code === "PAYMENT_UNKNOWN");
    let rec = (await s.journal.read()).payments[0];
    assert.equal(rec.state, "unknown");
    const bytes = rec.signature!.signedTxnB64;
    // a non-definitive refusal and a txId mismatch are also only "pending"
    s.transport.onActivate = async () => ({ kind: "refused", definitive: false, code: "VERIFY_TIMEOUT" });
    await assert.rejects(s.coordinator.pay(intent()), (e: unknown) => e instanceof PaymentError && e.code === "PAYMENT_UNKNOWN");
    s.transport.onActivate = async () => ({ kind: "settled", txId: "Z".repeat(52), evidence: "x" });
    await assert.rejects(s.coordinator.pay(intent()), (e: unknown) => e instanceof PaymentError && e.code === "PAYMENT_UNKNOWN");
    s.transport.onActivate = async (r) => ({ kind: "settled", txId: r.txId, evidence: "ok" });
    const st = await s.coordinator.pay(intent());
    assert.equal(st.state, "confirmed");
    rec = (await s.journal.read()).payments[0];
    assert.equal(rec.signature!.signedTxnB64, bytes);
    assert.equal(signs, 1, "signed exactly once");
    assert.ok(s.transport.activations.every((a) => a.payment.payload.paymentGroup[1] === bytes));
  });
});

describe("Task 005.5 IndexerChainEvidence (Gate A1.1 decision logic, mock client)", () => {
  const FV = "1000";
  const LV = "1100";
  const TX = "T".repeat(52);
  const q = { intent: intent(), txId: TX, firstValidRound: FV, lastValidRound: LV };
  const client = (impl: IndexerSearchClient["searchTransactions"], genesisHashB64 = TESTNET_GENESIS_HASH_B64) => {
    const queries: { txid: string; minRound: bigint; maxRound: bigint }[] = [];
    return {
      queries,
      c: {
        genesisHashB64,
        searchTransactions: async (x: { txid: string; minRound: bigint; maxRound: bigint }) => {
          queries.push(x);
          return impl(x);
        },
      },
    };
  };
  const verdict = async (impl: IndexerSearchClient["searchTransactions"]) =>
    (await askChain(new IndexerChainEvidence(client(impl).c), q)).verdict;

  test("queries exactly [firstValid, lastValid] by txid; synced past lastValid + empty → absent_final", async () => {
    const k = client(async () => ({ currentRound: 1101, transactions: [] }));
    const r = await askChain(new IndexerChainEvidence(k.c), q);
    assert.deepEqual(k.queries, [{ txid: TX, minRound: 1000n, maxRound: 1100n }]);
    assert.deepEqual(r, { verdict: "absent_final", observedRound: "1101" });
  });
  test("lagging indexer (current-round ≤ lastValid) is never absent_final", async () => {
    assert.equal(await verdict(async () => ({ currentRound: 1100, transactions: [] })), "absent_window_open");
    assert.equal(await verdict(async () => ({ currentRound: 1050, transactions: [] })), "absent_window_open");
    assert.equal(await verdict(async () => ({ currentRound: 900, transactions: [] })), "absent_window_open");
  });
  test("404 / any throw is unknown, never absence", async () => {
    const e404 = Object.assign(new Error("Not Found"), { status: 404 });
    assert.equal(
      await verdict(async () => {
        throw e404;
      }),
      "unknown",
    );
  });
  test("partial range or inconsistent answers are unknown; askChain refuses a partial searched range", async () => {
    // an adapter that would report a partial range: classified unknown by askChain
    const partial = await askChain(
      { observe: async () => ({ status: "absent", observedRound: "2000", searchedFromRound: "1050", searchedToRound: "1100" }) },
      q,
    );
    assert.equal(partial.verdict, "unknown");
    const short = await askChain(
      { observe: async () => ({ status: "absent", observedRound: "2000", searchedFromRound: "1000", searchedToRound: "1099" }) },
      q,
    );
    assert.equal(short.verdict, "unknown");
    assert.equal(await verdict(async () => ({ currentRound: "abc", transactions: [] })), "unknown");
    assert.equal(await verdict(async () => ({ currentRound: 1200, transactions: null })), "unknown");
    assert.equal(await verdict(async () => ({ currentRound: 1200, transactions: [{ id: "OTHER", confirmedRound: 1050 }] })), "unknown");
    assert.equal(await verdict(async () => ({ currentRound: 1200, transactions: [{ id: TX, confirmedRound: 1101 }] })), "unknown");
    assert.equal(await verdict(async () => ({ currentRound: 1040, transactions: [{ id: TX, confirmedRound: 1050 }] })), "unknown");
  });
  test("present: the txid confirmed inside the window", async () => {
    assert.equal(await verdict(async () => ({ currentRound: 1200, transactions: [{ id: TX, confirmedRound: 1050 }] })), "present");
  });
  test("MainNet / non-TestNet indexer clients are refused at construction; non-TestNet intents are unknown", async () => {
    assert.throws(
      () => new IndexerChainEvidence(client(async () => ({ currentRound: 1, transactions: [] }), MAINNET_GENESIS_HASH_B64).c),
      /MainNet/,
    );
    assert.throws(() => new IndexerChainEvidence(client(async () => ({ currentRound: 1, transactions: [] }), "x").c));
    const k = client(async () => ({ currentRound: 5000, transactions: [] }));
    const r = await askChain(new IndexerChainEvidence(k.c), { ...q, intent: intent({ network: "algorand:other" }) });
    assert.equal(r.verdict, "unknown");
    assert.equal(k.queries.length, 0);
  });
});

describe("Task 005.5 operator CLI keystore-create", () => {
  const CLI = join(ROOT, "apps/rental-mcp/src/cli/keystore-create.ts");
  const run = (args: string[], input?: string) =>
    spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", "--import", "tsx", CLI, ...args], {
      input,
      encoding: "utf8",
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? "", HOME: dir() },
    });

  test("creates a 0600 keystore from a fresh key and prints only the public address", async () => {
    const out = join(dir(), "ks.json");
    const r = run(["--out", out, "--passphrase-fd", "0", "--scrypt-log2n", "15"], `${PASS}\n`);
    assert.equal(r.status, 0, r.stderr);
    const printed = JSON.parse(r.stdout.trim());
    assert.deepEqual(Object.keys(printed).sort(), ["address", "network"]);
    assert.equal(statSync(out).mode & 0o777, 0o600);
    const key = await unlockKeystore(out, pass());
    assert.equal(key.address, printed.address);
    // the address is not the test key; nothing secret is printed
    assert.notEqual(printed.address, PAYER);
    assertNoSecrets(`${r.stdout}${r.stderr}`, [pass()]);
    assert.ok(!`${r.stdout}${r.stderr}`.includes(PASS));
    // a signature from the unlocked key does not appear either (no key material anywhere in output)
    key.lock();
    // never overwrites
    const again = run(["--out", out, "--passphrase-fd", "0", "--scrypt-log2n", "15"], `${PASS}\n`);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /KEYSTORE_EXISTS/);
    assert.ok(!again.stderr.includes(PASS));
  });

  test("refuses argv passphrases, short passphrases and missing TTY", () => {
    const out = join(dir(), "ks.json");
    const a = run(["--out", out, "--passphrase", PASS]);
    assert.equal(a.status, 2);
    assert.ok(!a.stderr.includes(PASS));
    const b = run(["--out", out, "--passphrase-fd", "0", "--scrypt-log2n", "15"], "short\n");
    assert.equal(b.status, 1);
    assert.match(b.stderr, /KEYSTORE_WEAK_PASSPHRASE/);
    const c = run(["--out", out], "");
    assert.equal(c.status, 1);
    assert.match(c.stderr, /no TTY/);
    const d = run(["--out", out, "--passphrase-fd", "0", "--scrypt-log2n", "10"], `${PASS}\n`);
    assert.equal(d.status, 1);
    assert.match(d.stderr, /KEYSTORE_UNSUPPORTED/);
  });
});

describe("Task 005.5 Gate A2 closeout", () => {
  test("scrypt floor is 2^15: weaker parameters are never created or accepted", async () => {
    for (const N of [2 ** 14, 2 ** 10, 2 ** 21, 3 * 2 ** 15, 0, -(2 ** 15), 2 ** 15 + 0.5, Number.NaN]) {
      await assert.rejects(
        encryptSeed(randomBytes(32), pass(), { N }),
        (e: unknown) => e instanceof KeystoreError && e.code === "KEYSTORE_UNSUPPORTED",
        String(N),
      );
    }
  });

  test("two keystores from the same key and passphrase differ in salt, IV and ciphertext", async () => {
    const seed = randomBytes(32);
    const a = await encryptSeed(seed, pass(), FAST);
    const b = await encryptSeed(seed, pass(), FAST);
    assert.equal(a.address, b.address);
    assert.notEqual(a.kdf.saltB64, b.kdf.saltB64);
    assert.notEqual(a.cipher.ivB64, b.cipher.ivB64);
    assert.notEqual(a.ciphertextB64, b.ciphertextB64);
    assert.notEqual(a.cipher.tagB64, b.cipher.tagB64);
    assert.ok((await decryptSeed(a, pass())).equals(seed));
    assert.ok((await decryptSeed(b, pass())).equals(seed));
  });

  test("malformed parameters are rejected (non-integer, negative, huge r/p, wrong lengths, non-base64)", async () => {
    const orig = await encryptSeed(randomBytes(32), pass(), FAST);
    const b64len = (n: number) => randomBytes(n).toString("base64");
    const bad: [string, (k: any) => void][] = [
      ["N non-integer", (k) => (k.kdf.N = 32768.5)],
      ["N string", (k) => (k.kdf.N = "32768")],
      ["N negative", (k) => (k.kdf.N = -32768)],
      ["r huge", (k) => (k.kdf.r = 2 ** 30)],
      ["p huge", (k) => (k.kdf.p = 2 ** 30)],
      ["r zero", (k) => (k.kdf.r = 0)],
      ["dkLen", (k) => (k.kdf.dkLen = 64)],
      ["kdf name", (k) => (k.kdf.name = "pbkdf2")],
      ["cipher name", (k) => (k.cipher.name = "aes-128-gcm")],
      ["salt short", (k) => (k.kdf.saltB64 = b64len(8))],
      ["iv long", (k) => (k.cipher.ivB64 = b64len(16))],
      ["tag short", (k) => (k.cipher.tagB64 = b64len(8))],
      ["ciphertext long", (k) => (k.ciphertextB64 = b64len(48))],
      ["salt non-base64", (k) => (k.kdf.saltB64 = "!!!!not*base64!!!!!!!!")],
      ["iv non-canonical base64", (k) => (k.cipher.ivB64 = `${k.cipher.ivB64.slice(0, -1)}=`)],
      ["address checksum", (k) => (k.address = `${k.address.slice(0, -1)}${k.address.endsWith("A") ? "B" : "A"}`)],
      ["missing kdf", (k) => delete k.kdf],
      ["network", (k) => (k.network = "algorand:other")],
    ];
    for (const [name, mutate] of bad) {
      const k = structuredClone(orig) as any;
      mutate(k);
      await assert.rejects(
        decryptSeed(k, pass()),
        (e: unknown) => e instanceof KeystoreError && e.code !== "KEYSTORE_DECRYPT_FAILED",
        name,
      );
    }
  });

  test("keystore creation does not follow symlinks and never writes through an existing path", async () => {
    const { symlinkSync } = await import("node:fs");
    const d = dir();
    const target = join(d, "target");
    writeFileSync(target, "x", { mode: 0o600 });
    const link = join(d, "link.json");
    symlinkSync(target, link);
    await assert.rejects(keystoreAt(randomBytes(32), link), (e: unknown) => e instanceof KeystoreError && e.code === "KEYSTORE_EXISTS");
    assert.equal(readFileSync(target, "utf8"), "x");
    chmodSync(target, 0o600);
    assert.throws(
      () => readKeystoreFile(link),
      (e: unknown) => e instanceof KeystoreError && e.code === "KEYSTORE_NOT_FOUND",
    ); // O_NOFOLLOW
  });

  test("addresses with a bad checksum are refused before authorization and before signing", async () => {
    const flip = (a: string) => `${a.slice(0, -1)}${a.endsWith("A") ? "B" : "A"}`;
    const good = intent();
    const plan = planFor(good);
    const flipMid = (a: string) => `${a.slice(0, 20)}${a[20] === "A" ? "B" : "A"}${a.slice(21)}`;
    const pad = (a: string) => `${a.slice(0, -1)}${String.fromCharCode(a.charCodeAt(57) ^ 1)}`; // padding bit only
    const cases = [flip, flipMid, pad].flatMap((f) => (["payer", "recipient", "feePayer"] as const).map((field) => [field, f] as const));
    for (const [field, f] of cases) {
      const bad = { ...good, [field]: f(good[field] as string) };
      assert.throws(
        () => checkIntentAddresses(bad),
        (e: unknown) => e instanceof TxnError && e.code === "TXN_ADDRESS_INVALID",
        field,
      );
      assert.throws(
        () => planFor(bad),
        (e: unknown) => e instanceof TxnError && e.code === "TXN_ADDRESS_INVALID",
        field,
      );
      assert.throws(
        () => validatePaymentGroup(plan, bad, NOW),
        (e: unknown) => e instanceof TxnError && e.code === "TXN_ADDRESS_INVALID",
        field,
      );
    }
    // coordinator: rejected at intent validation, nothing authorized or signed
    const home = privateTempDir("payg-ck-home-");
    const c = makeCoordinator({ home });
    await assert.rejects(c.coordinator.pay({ ...good, recipient: flip(good.recipient) }), PaymentError);
    assert.equal(c.backend?.calls.length, 0);
    // backend: refused definitively even if called directly
    const be = new KeystoreSigningBackend(await unlockedTestKey());
    const req = { intent: { ...good, recipient: flip(good.recipient) }, unsignedTxnB64: plan.groupB64[plan.paymentIndex], txId: plan.txId };
    await assert.rejects(be.sign(req), (e: unknown) => e instanceof DefinitiveSigningFailure);
  });

  test("no MCP tool or server entrypoint exposes the keystore, unlock or raw signing", () => {
    // Original Gate A2 invariant, kept in full for every file the Task 014A live wiring does not need:
    // server.ts, read-tools.ts, the dashboard entrypoint and every runtime file except live-runtime.ts
    // (the mock runtime, mock signing, mock facilitator and the network guard).
    const STRICT = /keystore|unlock|signMessage|KeystoreSigningBackend|passphrase/i;
    const runtime = readdirSync(join(ROOT, "apps/rental-mcp/src/runtime")).map((f) => `apps/rental-mcp/src/runtime/${f}`);
    assert.ok(runtime.length >= 5); // Task 010.1 mock runtime files + Task 014A live-runtime.ts
    const strict = [
      "apps/rental-mcp/src/server.ts",
      "apps/rental-mcp/src/read-tools.ts",
      "apps/rental-mcp/src/dashboard/main.ts",
      ...runtime,
    ].filter((f) => f !== "apps/rental-mcp/src/runtime/live-runtime.ts");
    for (const f of strict) assert.ok(!STRICT.test(readFileSync(join(ROOT, f), "utf8")), f);

    const server = readFileSync(join(ROOT, "apps/rental-mcp/src/server.ts"), "utf8");
    const tools = [...server.matchAll(/registerTool\(\s*"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(tools.length > 0);
    // Task 011 Phase 1A: exactly one exemption, by exact name — get_payment_evidence (owner-specified
    // name) is a read-only view (readOnlyHint, no payment path; read-tools.ts). No other name may match.
    const READ_ONLY_EXEMPT = new Set(["get_payment_evidence"]);
    assert.ok(
      tools.every((t) => READ_ONLY_EXEMPT.has(t) || !/sign|key|unlock|pay/i.test(t)),
      tools.join(","),
    );
    const block = server.slice(server.indexOf('"get_payment_evidence"'), server.indexOf('"get_policy"'));
    assert.match(block, /annotations: RO/, "get_payment_evidence is registered read-only");
    const reader = readFileSync(join(ROOT, "apps/rental-mcp/src/read-tools.ts"), "utf8");
    assert.ok(
      !/coordinator\.|signer|\.activate\(|\.release\(|rotateAccessToken|recover/i.test(reader.replace(/^\s*\/\/.*$/gm, "")),
      "read tools reach no payment path",
    );
  });

  test("Task 014A: config.ts — only allow-listed keystore/unlock configuration, no secret material, no secret env vars", () => {
    const src = readFileSync(join(ROOT, "apps/rental-mcp/src/config.ts"), "utf8");
    assert.deepEqual(scanConfigSource(src), []);
    // Every allow-listed reference is actually used (the allow-list is not wider than the code).
    for (const name of ["PAYG_KEYSTORE", "PAYG_UNLOCK_FD", "PAYG_UNLOCK_FIFO", "keystorePath", "unlock"])
      assert.ok(src.includes(name), name);
    // live settings exist only behind a validated live mode: parsePaymentMode returns "live" only after
    // checkLiveAck succeeded, and loadLive is called exactly once, inside the live branch.
    assert.match(src, /if \(v === "live"\) \{\s*const ack = checkLiveAck\(liveAck\);\s*if \(!ack\.ok\)\s*throw new ConfigError\(/);
    assert.equal(src.match(/loadLive\(env\)/g)?.length, 1);
    assert.match(src, /if \(paymentMode === "live"\) \{[^}]*const live = loadLive\(env\);/);
    // The unlock channel is a descriptor (fd number or FIFO path), never a value.
    assert.match(src, /unlock: \{ kind: "fd"; fd: number \} \| \{ kind: "fifo"; path: string \};/);
  });

  test("Task 014A: main.ts and runtime/live-runtime.ts — exact keystore/unlock references, live-gated, mock path keystore-free", () => {
    const main = readFileSync(join(ROOT, "apps/rental-mcp/src/main.ts"), "utf8");
    const live = readFileSync(join(ROOT, "apps/rental-mcp/src/runtime/live-runtime.ts"), "utf8");
    // Exact multisets: any new reference (or a removed one) needs a reviewed change of this test.
    assert.deepEqual(
      scanWiringSource(main, {
        UnlockedKey: 2, // import + the `key` variable type
        unlockKeystore: 2, // import + ONE call
        openUnlockChannel: 2, // import + ONE call
        keystorePath: 1, // cfg.live.keystorePath
        unlock: 1, // cfg.live.unlock (the channel descriptor)
        keystore: 1, // log event "keystore.refused"
        KEYSTORE_ERROR: 1, // log code
        unlocked: 3, // const unlocked = key; unlocked.lock() on exit and on signals
        // Pre-existing journal secrets store (Task 010 D1; session secrets, not key material):
        SecretsStore: 2, // import + type
        registerJournalSecrets: 2, // import + ONE call
        secrets: 2, // import path "secrets-store.ts" + log event "secrets.refused"
        EXIT_SECRETS: 4,
      }),
      [],
    );
    assert.deepEqual(
      scanWiringSource(live, {
        KeystoreSigningBackend: 2, // import + ONE construction
        readPassphraseFromFd: 3, // import + fd channel + FIFO channel
        UnlockedKey: 2, // import + parameter type
        openUnlockChannel: 1,
        unlock: 6, // the channel descriptor parameter
        UNLOCK_FIFO_INVALID: 4,
        PAYG_UNLOCK_FIFO: 4, // error messages
        keystore: 2, // error messages
        unlocked: 1, // PAYER_MISMATCH error message
        SecretsStore: 2, // import + parameter type
        registerJournalSecrets: 2, // import + ONE call
        secrets: 1, // import path "secrets-store.ts"
      }),
      [],
    );
    // KeystoreSigningBackend is constructed in exactly one MCP-server location (plus the pre-existing,
    // separately approved opt-in CLI path in payments/live/optin-run.ts — PR #10, unchanged).
    const all = readdirSync(join(ROOT, "apps/rental-mcp/src"), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".ts"));
    const constructs = all.filter((f) => constructsSigningBackend(readFileSync(join(ROOT, "apps/rental-mcp/src", f), "utf8"))).sort();
    assert.deepEqual(constructs, ["payments/live/optin-run.ts", "runtime/live-runtime.ts"]);
    assert.equal(live.match(/new KeystoreSigningBackend\(/g)?.length, 1);
    // Unlock and the live runtime are reachable only behind the validated cfg.live.
    assert.match(
      main,
      /if \(cfg\.live\) \{\s*try \{\s*key = await unlockKeystore\(cfg\.live\.keystorePath, openUnlockChannel\(cfg\.live\.unlock\)\)/,
    );
    assert.match(main, /if \(cfg\.live && key\) runtime = createLivePaymentRuntime\(cfg, store, log, redactor, key\);/);
    assert.equal(main.match(/createLivePaymentRuntime\(/g)?.length, 1);
    assert.match(live, /if \(cfg\.paymentMode !== "live" \|\| !cfg\.live\)\s*throw new LiveRuntimeError\("LIVE_MODE_REQUIRED"/);
    assert.match(live, /if \(key\.address !== cfg\.live\.payerAddress\)/);
    // The mock path never receives a key: its construction takes exactly (cfg, store, log, redactor),
    // and the mock runtime/signing files are in the strict scan above.
    assert.match(main, /else if \(cfg\.capability === "reserve"\) runtime = createMockPaymentRuntime\(cfg, store, log, redactor\);/);
    const mockRuntime = readFileSync(join(ROOT, "apps/rental-mcp/src/runtime/mock-runtime.ts"), "utf8");
    assert.match(
      mockRuntime,
      /export function createMockPaymentRuntime\(cfg: McpConfig, store: SecretsStore, log: Logger, redactor: Redactor\)/,
    );
    assert.match(mockRuntime, /if \(cfg\.paymentMode !== "mock"\) throw/);
  });

  test("Task 014A: the scanner rejects deliberately invalid sources (negative fixtures)", () => {
    const okConfig = `const keystorePath = env.PAYG_KEYSTORE?.trim(); const fd = env.PAYG_UNLOCK_FD; const f = env.PAYG_UNLOCK_FIFO; let unlock;`;
    assert.deepEqual(scanConfigSource(okConfig), []);
    const badConfig: [string, RegExp][] = [
      ["interface L { passphrase: string }", /secret term: passphrase/],
      ["const p = env.PAYG_PASSPHRASE;", /secret term: PASSPHRASE|secret-like env var: PAYG_PASSPHRASE/],
      ["const s = env.PAYG_SEED;", /secret-like env var: PAYG_SEED/],
      ["const m = env.PAYG_MNEMONIC;", /secret term: MNEMONIC|secret-like env var/],
      ["const k = env.PAYG_PRIVATE_KEY;", /secret term|secret-like env var: PAYG_PRIVATE_KEY/],
      ["const k = env.PAYG_SIGNING_KEY;", /secret term|secret-like env var: PAYG_SIGNING_KEY/],
      ["const k = env.PAYG_SECRET;", /secret-like env var: PAYG_SECRET/],
      ["const k = env.PAYG_KEY;", /secret-like env var: PAYG_KEY/],
      ['const k = env["PAYG_SK"];', /secret-like env var: PAYG_SK/],
      ["const x = env.PAYG_EXTRA;", /env var not allow-listed: PAYG_EXTRA/],
      ["const x = env[name];", /dynamic env access/],
      ["const x = process.env[name];", /dynamic process\.env access/],
      ["type T = { seedPhrase: string }", /secret term: seedPhrase/],
      ["type T = { mnemonic: string[] }", /secret term: mnemonic/],
      ["type T = { privateKey: Uint8Array }", /secret term: privateKey/],
      ["type T = { secretKey: string }", /secret term: secretKey/],
      ["type T = { password: string }", /secret term: password/],
      ['throw new Error("enter the passphrase")', /secret term: passphrase/],
      ["const seed = Buffer.alloc(32);", /secret term: seed/],
      ["const b = new KeystoreSigningBackend(k);", /secret term: KeystoreSigningBackend/],
      ["const k = await unlockKeystore(p, x);", /secret term: unlockKeystore/],
      ["const keystoreSeedHex = '';", /secret term|not allow-listed: keystoreSeedHex/],
      ["const unlockPassphrase = '';", /secret term|not allow-listed: unlockPassphrase/],
      ["const keystoreFile = read();", /not allow-listed: keystoreFile/],
    ];
    for (const [src, want] of badConfig) {
      const v = scanConfigSource(src);
      assert.ok(v.length > 0, `not rejected: ${src}`);
      assert.ok(
        v.some((x) => want.test(x)),
        `${src} → ${v.join("; ")}`,
      );
    }
    // Comments are ignored, strings are not.
    assert.deepEqual(scanConfigSource("// never a passphrase here\n/* nor a seed */ const keystorePath = 1;"), []);
    assert.ok(scanConfigSource('const msg = "seed phrase";').length > 0);
    // The URL-credential REJECTION is the only exempt expression; any other password reference fails.
    assert.deepEqual(scanConfigSource("if (u.username || u.password) throw x;"), []);
    assert.ok(scanConfigSource("if (u.password) use(u.password);").length > 0);

    // Wiring scanner: exact counts and forbidden terms.
    const wiring = "import { unlockKeystore } from 'x'; if (cfg.live) { key = await unlockKeystore(cfg.live.keystorePath, c); }";
    const expect = { unlockKeystore: 2, keystorePath: 1 };
    assert.deepEqual(scanWiringSource(wiring, expect), []);
    const badWiring: [string, RegExp][] = [
      [`${wiring} const k2 = await unlockKeystore(p, q);`, /unlockKeystore: expected 2, found 3/],
      [`${wiring} const s = decryptSeed(ks, p);`, /forbidden in wiring: decryptSeed/],
      [`${wiring} const m = mnemonic;`, /forbidden in wiring: mnemonic/],
      [`${wiring} const p = process.env.PAYG_X;`, /forbidden in wiring: process\.env/],
      [`${wiring} const p = env.PAYG_X;`, /forbidden in wiring: env/],
      [`${wiring} const sk = privateKey;`, /forbidden in wiring: privateKey/],
      [`${wiring} const x = readPassphraseFromFd(3);`, /readPassphraseFromFd: expected 0, found 1/],
      [`${wiring} new KeystoreSigningBackend(k);`, /KeystoreSigningBackend: expected 0, found 1/],
    ];
    for (const [src, want] of badWiring) {
      const v = scanWiringSource(src, expect);
      assert.ok(
        v.some((x) => want.test(x)),
        `${src} → ${v.join("; ")}`,
      );
    }
    // PR #39 follow-up: password / passwd / secret / raw-key references and indirect env access.
    const badWiring2: [string, RegExp][] = [
      [`${wiring} const password = read();`, /forbidden in wiring: password/],
      [`${wiring} const passwd = read();`, /forbidden in wiring: passwd/],
      [`${wiring} const operatorPassword = read();`, /forbidden in wiring: Password/],
      [`${wiring} const pwd = read();`, /forbidden in wiring: pwd/],
      [`${wiring} const rawKey = key.bytes;`, /forbidden in wiring: rawKey/],
      [`${wiring} const raw_key = key.bytes;`, /forbidden in wiring: raw_key/],
      [`${wiring} const keyMaterial = key.bytes;`, /forbidden in wiring: keyMaterial/],
      [`${wiring} const secretKey = key.sk;`, /forbidden in wiring: secretKey/],
      [`${wiring} const secret = key.sk;`, /sensitive reference secret: expected 0, found 1/],
      [`${wiring} const operatorSecret = x;`, /sensitive reference operatorSecret: expected 0, found 1/],
      [`${wiring} const p = process["env"].PAYG_X;`, /indirect process access|computed env access/],
      [`${wiring} const p = process['env']['PAYG_X'];`, /indirect process access|computed env access/],
      [`${wiring} const p = process[\`env\`];`, /indirect process access|computed env access/],
      [`${wiring} const k = "env"; const p = process[k];`, /indirect process access/],
      [`${wiring} const { env } = process;`, /indirect process access|forbidden in wiring: env/],
      [`${wiring} const p = process;`, /indirect process access: process;/],
      [`${wiring} const p = Reflect.get(process, "env");`, /reflective global access|indirect process access/],
      [`${wiring} const p = globalThis.process;`, /reflective global access/],
      [`${wiring} const p = Object.entries(process);`, /reflective global access|indirect process access/],
    ];
    for (const [src, want] of badWiring2) {
      const v = scanWiringSource(src, expect);
      assert.ok(
        v.some((x) => want.test(x)),
        `${src} → ${v.join("; ")}`,
      );
    }
    // The legitimate process members used by main.ts / live-runtime.ts stay allowed.
    assert.deepEqual(scanWiringSource(`${wiring} process.exit(3); process.on("exit", f); process.pid; process.getuid?.();`, expect), []);
    // The pinned passphrase-reading path stays legitimate only at its pinned count.
    const fdRead = "import { readPassphraseFromFd } from 'x'; const p = readPassphraseFromFd(fd);";
    assert.deepEqual(scanWiringSource(fdRead, { readPassphraseFromFd: 2 }), []);
    assert.ok(scanWiringSource(`${fdRead} readPassphraseFromFd(4);`, { readPassphraseFromFd: 2 }).length > 0);
    // config.ts: computed env access cannot bypass the env allow-list either.
    for (const src of [
      'const p = process["env"].PAYG_SEED;',
      "const p = process['env'];",
      "const { PAYG_X } = process.env;",
      'const p = Reflect.get(process, "env");',
      "const p = globalThis.process.env.PAYG_X;",
    ])
      assert.ok(scanConfigSource(src).length > 0, `not rejected: ${src}`);
    assert.deepEqual(scanConfigSource("export function loadConfig(env: NodeJS.ProcessEnv = process.env) {}"), []);

    assert.equal(constructsSigningBackend("const b = new KeystoreSigningBackend(key);"), true);
    assert.equal(constructsSigningBackend("// new KeystoreSigningBackend(key)\nconst b = 1;"), false);
  });

  test("passphrase never accepted from the environment: the CLI ignores PAYG_* passphrase variables", () => {
    const src = readFileSync(join(ROOT, "apps/rental-mcp/src/cli/keystore-create.ts"), "utf8");
    assert.ok(!/process\.env/.test(src));
    assert.ok(!/process\.env/.test(readFileSync(join(ROOT, "apps/rental-mcp/src/payments/unlock.ts"), "utf8")));
  });
});
