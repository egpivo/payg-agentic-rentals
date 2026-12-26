// Task 010.1 (Gate D1): mock payment infrastructure for the MCP runtime (mock mode only).
//
// - EphemeralMockSigningBackend: a SigningBackend whose Ed25519 key is 32 random bytes generated
//   in memory when the process starts. It is never written to disk, never exported, never read
//   from the environment, never funded and never valid on any live network. Every payment still
//   goes PaymentCoordinator → GuardedSigner (policy re-check, authorization, plan binding and
//   signature verification) → this backend; nothing here bypasses the payment core.
// - MockChainParams: chain parameters (TestNet genesis as a fixed identifier, a round anchor at the
//   current time) computed locally. No algod, no indexer, no network.
import { createPrivateKey, createPublicKey, sign as cryptoSign, randomBytes } from "node:crypto";
import { Address } from "@algorandfoundation/algokit-utils/common";
import { decodeTransaction, encodeSignedTransaction } from "@algorandfoundation/algokit-utils/transact";
import {
  algorandSigningMessage,
  type ChainParamsSource,
  type ChainView,
  type SignedPayment,
  type SigningBackend,
  type SigningRequest,
} from "../payments/index.ts";
import { MOCK_GENESIS_HASH_B64 } from "./mock-constants.ts";

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export class EphemeralMockSigningBackend implements SigningBackend {
  readonly id = "mock-ephemeral";
  readonly address: string;
  private readonly key: ReturnType<typeof createPrivateKey>;
  /** Count of signatures produced by this process (audit; no secret material). */
  signatures = 0;
  constructor(private readonly onSigned?: (e: { paymentId: string; txId: string }) => void) {
    this.key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, randomBytes(32)]), format: "der", type: "pkcs8" });
    const pub = createPublicKey(this.key).export({ format: "der", type: "spki" }).subarray(-32);
    this.address = new Address(new Uint8Array(pub)).toString();
  }
  async sign(req: SigningRequest): Promise<SignedPayment> {
    const txn = decodeTransaction(new Uint8Array(Buffer.from(req.unsignedTxnB64, "base64")));
    const sig = new Uint8Array(cryptoSign(null, algorandSigningMessage(txn), this.key));
    const signedTxnB64 = Buffer.from(encodeSignedTransaction({ txn, sig })).toString("base64");
    const txId = txn.txId();
    this.signatures++;
    this.onSigned?.({ paymentId: req.intent.paymentId, txId });
    return { txId, signedTxnB64, signerId: this.id };
  }
}

/** TestNet genesis, used only as the network identifier the provider pins; nothing is sent (mock-constants.ts). */
export { MOCK_GENESIS_HASH_B64 };
export const MOCK_ANCHOR_ROUND = 1_000_000n;

export class MockChainParams implements ChainParamsSource {
  constructor(private readonly nowSec: () => number) {}
  async view(): Promise<ChainView> {
    return {
      genesisHashB64: MOCK_GENESIS_HASH_B64,
      genesisId: "testnet-v1.0",
      anchor: { round: MOCK_ANCHOR_ROUND, timeSec: this.nowSec() - 2 },
      minFee: 1000n,
      feePerByte: 0n,
    };
  }
}
