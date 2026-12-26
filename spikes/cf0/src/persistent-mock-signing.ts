// CF-0 spike (outside payments/): the design's PersistentMockSigningBackend (§3.4). Same signing
// code as runtime/mock-signing.ts EphemeralMockSigningBackend, but the 32-byte MOCK seed is given
// by the caller (generated once, stored sealed in Durable Object storage). Never funded; MOCK only.
import { createPrivateKey, createPublicKey, sign as cryptoSign } from "node:crypto";
import { Address } from "@algorandfoundation/algokit-utils/common";
import { decodeTransaction, encodeSignedTransaction } from "@algorandfoundation/algokit-utils/transact";
import { algorandSigningMessage, type SignedPayment, type SigningBackend, type SigningRequest } from "../../../apps/rental-mcp/src/payments/index.ts";

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export class PersistentMockSigningBackend implements SigningBackend {
  readonly id = "mock-persistent";
  readonly address: string;
  private readonly key: ReturnType<typeof createPrivateKey>;
  constructor(seed: Buffer) {
    this.key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
    const pub = createPublicKey(this.key).export({ format: "der", type: "spki" }).subarray(-32);
    this.address = new Address(new Uint8Array(pub)).toString();
  }
  async sign(req: SigningRequest): Promise<SignedPayment> {
    const txn = decodeTransaction(new Uint8Array(Buffer.from(req.unsignedTxnB64, "base64")));
    const sig = new Uint8Array(cryptoSign(null, algorandSigningMessage(txn), this.key));
    return { txId: txn.txId(), signedTxnB64: Buffer.from(encodeSignedTransaction({ txn, sig })).toString("base64"), signerId: this.id };
  }
}
