// KeystoreSigningBackend (Task 005.5, module 3): the first real SigningBackend. It is only ever
// used BEHIND GuardedSigner (which re-checks authorization, policy, intent and the full plan, and
// verifies the output again). It holds no key itself: it borrows an operator-unlocked UnlockedKey.
//
// Its own independent checks, all BEFORE the key is touched (failures are DefinitiveSigningFailure,
// i.e. provably nothing was signed):
//   - the key is unlocked;
//   - the intent's network is Algorand TestNet and its payer is the key's address;
//   - the bytes decode to a canonical transaction whose re-encoding is byte-identical;
//   - genesis hash/id are TestNet (MainNet is refused explicitly);
//   - the sender is the key's address, no rekey, and the txId is the requested txId.
// After signing it verifies its own Ed25519 signature (verifyAlgorandSignature) before returning.
// A signature that fails self-verification is an AMBIGUOUS outcome (a plain Error): something was
// produced with the key, so the claim must be kept (Task 005.3.2 contract).
//
// Never: re-signs on its own, falls back to another signer, logs or returns key material.
import { decodeTransaction, encodeSignedTransaction, encodeTransactionRaw } from "@algorandfoundation/algokit-utils/transact";
import { algorandSigningMessage, checkIntentAddresses, verifyAlgorandSignature } from "./algorand.ts";
import type { SignerAudit, SignerAuditVerdict } from "./evidence.ts";
import { MAINNET_GENESIS_HASH_B64, TESTNET_CAIP2, TESTNET_GENESIS_HASH_B64, TESTNET_GENESIS_ID } from "./keystore.ts";
import { DefinitiveSigningFailure, type SignedPayment, type SigningBackend, type SigningRequest } from "./signer.ts";
import type { UnlockedKey } from "./unlock.ts";

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");

export class KeystoreSigningBackend implements SigningBackend, SignerAudit {
  readonly id: string;
  /** In-process audit: paymentIds for which this backend invoked the key (attempted or produced). */
  readonly #invoked = new Set<string>();

  constructor(private readonly key: UnlockedKey) {
    this.id = `keystore:${key.address}`;
  }

  async sign(req: SigningRequest): Promise<SignedPayment> {
    const refuse = (why: string): never => {
      throw new DefinitiveSigningFailure(`keystore signer refused: ${why}`);
    };
    if (this.key.locked) refuse("key is locked");
    if (req.intent.network !== TESTNET_CAIP2) refuse("intent is not for Algorand TestNet");
    if (req.intent.payer !== this.key.address) refuse("intent payer is not this key");
    try {
      checkIntentAddresses(req.intent);
    } catch {
      refuse("an intent address fails its checksum");
    }
    let raw: Uint8Array;
    let txn: ReturnType<typeof decodeTransaction>;
    try {
      raw = new Uint8Array(Buffer.from(req.unsignedTxnB64, "base64"));
      if (raw.length === 0 || b64(raw) !== req.unsignedTxnB64) throw new Error("x");
      txn = decodeTransaction(raw);
    } catch {
      return refuse("transaction is not decodable");
    }
    if (b64(encodeTransactionRaw(txn)) !== req.unsignedTxnB64) refuse("transaction is not canonically encoded");
    const gh = txn.genesisHash ? b64(txn.genesisHash) : "";
    if (gh === MAINNET_GENESIS_HASH_B64) refuse("MainNet transactions are refused");
    if (gh !== TESTNET_GENESIS_HASH_B64 || txn.genesisId !== TESTNET_GENESIS_ID) refuse("transaction is not for Algorand TestNet");
    if (txn.sender.toString() !== this.key.address) refuse("transaction sender is not this key");
    if (txn.rekeyTo) refuse("rekey is refused");
    if (txn.txId() !== req.txId) refuse("txId does not match the requested txId");

    // ---- key use starts here: from now on any failure is ambiguous
    this.#invoked.add(req.intent.paymentId);
    const sig = this.key.signMessage(algorandSigningMessage(txn));
    if (!verifyAlgorandSignature(txn, sig)) throw new Error("keystore signer produced a signature that does not verify");
    return { txId: req.txId, signedTxnB64: b64(encodeSignedTransaction({ txn, sig })), signerId: this.id };
  }

  /**
   * SignerAudit (owner resolution). This audit is process-local and lost on restart, so it can
   * never guarantee "no_signature": it answers signature_exists or unknown only.
   */
  async verdict(q: { paymentId: string }): Promise<SignerAuditVerdict> {
    return this.#invoked.has(q.paymentId) ? "signature_exists" : "unknown";
  }
}
