// Task 015 CF-4 (design §3.4, D-2 decided with conditions §3.6): the renter's MOCK payer key on a
// hosted MCP. One stable, never-funded MOCK key per renter identity, generated randomly on first
// use, stored SEALED (AES-256-GCM, the sealing key derived by the caller from a Worker secret,
// additional data = the renter id) and loaded at start. It is never exported, never logged and
// never returned by a tool; the seed is registered with the redactor on load.
//
// Next to EphemeralMockSigningBackend (mock-signing.ts) and outside apps/rental-mcp/src/payments/:
// it implements the same `SigningBackend` interface, so every payment still goes
// PaymentCoordinator -> GuardedSigner (policy re-check, authorization, plan binding, signature
// verification) -> this backend. MOCK only: it is wired only by the hosted MOCK runtime
// (hosted-mock-runtime.ts), whose only verifier is the mock facilitator.
//
// Storage is injected (`SealedKeySlot`): on Workers it is one row in the RenterDO's SQLite storage.
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, sign as cryptoSign, randomBytes } from "node:crypto";
import { Address } from "@algorandfoundation/algokit-utils/common";
import { decodeTransaction, encodeSignedTransaction } from "@algorandfoundation/algokit-utils/transact";
import type { Redactor } from "../log.ts";
import { algorandSigningMessage, type SignedPayment, type SigningBackend, type SigningRequest } from "../payments/index.ts";

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
export const SEALED_PREFIX = "enc:v1:";

export class MockKeyError extends Error {
  constructor(
    readonly code: "MOCK_KEY_SEAL_INVALID" | "MOCK_KEY_UNSEAL_FAILED" | "MOCK_KEY_LOST",
    message: string,
  ) {
    super(message);
  }
}

/** Where the sealed seed lives (one slot per renter identity). Never sees the plaintext. */
export interface SealedKeySlot {
  read(): string | null;
  write(sealed: string): void;
}

/** AES-256-GCM seal of `plain` bound to `aad`: `enc:v1:` + base64url(iv | tag | ciphertext). */
export function sealSeed(key: Buffer, aad: string, plain: Buffer): string {
  if (key.length !== 32) throw new MockKeyError("MOCK_KEY_SEAL_INVALID", "sealing key must be 32 bytes");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return SEALED_PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64url");
}

/** Inverse of sealSeed. A wrong key or other additional data fails (MOCK_KEY_UNSEAL_FAILED). */
export function openSeed(key: Buffer, aad: string, sealed: string): Buffer {
  if (key.length !== 32) throw new MockKeyError("MOCK_KEY_SEAL_INVALID", "sealing key must be 32 bytes");
  if (!sealed.startsWith(SEALED_PREFIX)) throw new MockKeyError("MOCK_KEY_UNSEAL_FAILED", "sealed MOCK key has an unknown format");
  const raw = Buffer.from(sealed.slice(SEALED_PREFIX.length), "base64url");
  if (raw.length !== 12 + 16 + 32) throw new MockKeyError("MOCK_KEY_UNSEAL_FAILED", "sealed MOCK key has an unexpected length");
  try {
    const d = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    d.setAAD(Buffer.from(aad, "utf8"));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
  } catch {
    throw new MockKeyError("MOCK_KEY_UNSEAL_FAILED", "sealed MOCK key does not open for this renter");
  }
}

/** The Algorand address of an Ed25519 seed (public; safe to store and show). */
export function mockAddressOfSeed(seed: Buffer): string {
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
  return new Address(new Uint8Array(createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32))).toString();
}

export interface PersistentMockKeyOptions {
  slot: SealedKeySlot;
  /** 32-byte AES-256-GCM key, derived by the caller from a Worker secret (never stored). */
  sealKey: Buffer;
  /** Additional data binding the sealed blob to one renter identity. */
  aad: string;
  redactor: Redactor;
  /**
   * Called before a NEW key is generated. It must throw if the renter still has records that name
   * an earlier payer (a lost key is never silently replaced; design §3.4: "a new key is created
   * only for a renter with no rentals left").
   */
  beforeGenerate?: () => void;
  onSigned?: (e: { paymentId: string; txId: string }) => void;
}

export class PersistentMockSigningBackend implements SigningBackend {
  readonly id = "mock-persistent";
  readonly address: string;
  /** True when this instance generated the key (first use); false when it was loaded. */
  readonly generated: boolean;
  private readonly key: ReturnType<typeof createPrivateKey>;
  /** Count of signatures produced by this instance (audit; no secret material). */
  signatures = 0;

  constructor(private readonly o: PersistentMockKeyOptions) {
    const sealed = o.slot.read();
    let seed: Buffer;
    if (sealed === null) {
      o.beforeGenerate?.();
      seed = randomBytes(32);
      o.slot.write(sealSeed(o.sealKey, o.aad, seed));
      this.generated = true;
    } else {
      seed = openSeed(o.sealKey, o.aad, sealed);
      this.generated = false;
    }
    if (seed.length !== 32) throw new MockKeyError("MOCK_KEY_UNSEAL_FAILED", "sealed MOCK key has an unexpected length");
    // Registered so that no log line or tool output can ever carry the seed (any encoding we produce).
    o.redactor.add(seed.toString("hex"));
    o.redactor.add(seed.toString("base64"));
    o.redactor.add(seed.toString("base64url"));
    this.key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: "der", type: "pkcs8" });
    seed.fill(0);
    const pub = createPublicKey(this.key).export({ format: "der", type: "spki" }).subarray(-32);
    this.address = new Address(new Uint8Array(pub)).toString();
  }

  async sign(req: SigningRequest): Promise<SignedPayment> {
    const txn = decodeTransaction(new Uint8Array(Buffer.from(req.unsignedTxnB64, "base64")));
    const sig = new Uint8Array(cryptoSign(null, algorandSigningMessage(txn), this.key));
    const signedTxnB64 = Buffer.from(encodeSignedTransaction({ txn, sig })).toString("base64");
    const txId = txn.txId();
    this.signatures++;
    this.o.onSigned?.({ paymentId: req.intent.paymentId, txId });
    return { txId, signedTxnB64, signerId: this.id };
  }
}
