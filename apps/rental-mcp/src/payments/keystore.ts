// Encrypted keystore file (Task 005.5, module 1). Established primitives from node:crypto only:
//   KDF:  scrypt (RFC 7914), default N = 2^17, r = 8, p = 1, dkLen = 32, 16-byte random salt
//   AEAD: AES-256-GCM, 12-byte random IV, 16-byte tag
// The AEAD's additional authenticated data is the canonical JSON of every header field (format,
// version, network, genesis hash, address, KDF params, salt, cipher name, IV), so changing ANY field
// (including the KDF params or the address) makes decryption fail. After decryption the seed must
// derive the stored address. No custom cryptography: this module only arranges standard calls.
//
// File rules: created exclusively (never overwrites) with mode 0600 and fsync'd; on read the file
// must be a regular file owned by this user with no group/other permission bits.
//
// The plaintext is the 32-byte Ed25519 seed of ONE Algorand TestNet account. MainNet is refused at
// creation and at unlock. Errors carry fixed messages: never a path's contents, a passphrase,
// a seed or a derived key.
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, randomBytes, scrypt as scryptCb } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { Address } from "@algorandfoundation/algokit-utils/common";
import { canonicalJson } from "./canonical.ts";

export const KEYSTORE_FORMAT = "payg-algorand-keystore";
export const KEYSTORE_VERSION = 1;
export const TESTNET_GENESIS_HASH_B64 = "SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe1J4hfqaZv6I=";
export const TESTNET_GENESIS_ID = "testnet-v1.0";
export const TESTNET_CAIP2 = "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe";
/** Refused everywhere (listed so the refusal is explicit, not accidental). */
export const MAINNET_GENESIS_HASH_B64 = "wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=";

/** Default scrypt cost: N = 2^17 (≈128 MiB, ≈0.3–1 s on a laptop). */
export const SCRYPT_DEFAULT = { N: 2 ** 17, r: 8, p: 1 } as const;
/**
 * Why N = 2^17 by default: it is the cost recommended for interactive logins in current guidance
 * (OWASP: N ≥ 2^17, r = 8, p = 1), about 128 MiB and well under a second per unlock, which is
 * acceptable for a once-per-session operator action and makes offline passphrase guessing costly.
 * Floor: 2^15 (32 MiB) for every keystore. Nothing weaker is ever created or accepted; tests use
 * the floor to stay fast. r and p are fixed (8, 1); the ceiling 2^20 bounds memory (1 GiB).
 */
export const SCRYPT_MIN_N = 2 ** 15;
export const SCRYPT_MAX_N = 2 ** 20;
export const MIN_PASSPHRASE_BYTES = 12;

export type KeystoreErrorCode =
  | "KEYSTORE_EXISTS"
  | "KEYSTORE_NOT_FOUND"
  | "KEYSTORE_PERMISSIONS"
  | "KEYSTORE_CORRUPT"
  | "KEYSTORE_UNSUPPORTED"
  | "KEYSTORE_WRONG_NETWORK"
  | "KEYSTORE_WEAK_PASSPHRASE"
  /** Wrong passphrase OR tampered file: indistinguishable by design (AEAD). */
  | "KEYSTORE_DECRYPT_FAILED";

export class KeystoreError extends Error {
  override readonly name = "KeystoreError";
  constructor(
    readonly code: KeystoreErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface KeystoreHeader {
  format: typeof KEYSTORE_FORMAT;
  version: typeof KEYSTORE_VERSION;
  network: typeof TESTNET_CAIP2;
  genesisHashB64: typeof TESTNET_GENESIS_HASH_B64;
  address: string;
  kdf: { name: "scrypt"; N: number; r: number; p: number; dkLen: 32; saltB64: string };
  cipher: { name: "aes-256-gcm"; ivB64: string };
}
export interface KeystoreFile extends KeystoreHeader {
  cipher: KeystoreHeader["cipher"] & { tagB64: string };
  ciphertextB64: string;
}

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Ed25519 private KeyObject from a seed; the temporary DER buffer is zeroized. */
export function ed25519KeyFromSeed(seed: Buffer) {
  if (seed.length !== 32) throw new KeystoreError("KEYSTORE_CORRUPT", "key material has the wrong length");
  const der = Buffer.alloc(PKCS8_ED25519_PREFIX.length + 32);
  try {
    PKCS8_ED25519_PREFIX.copy(der, 0);
    seed.copy(der, PKCS8_ED25519_PREFIX.length);
    return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  } finally {
    der.fill(0);
  }
}

/** Algorand address of a seed. */
export function addressOfSeed(seed: Buffer): string {
  const pub = createPublicKey(ed25519KeyFromSeed(seed)).export({ format: "der", type: "spki" }).subarray(-32);
  return new Address(new Uint8Array(pub)).toString();
}

const scrypt = (pass: Buffer, salt: Buffer, kdf: { N: number; r: number; p: number }) =>
  new Promise<Buffer>((resolve, reject) =>
    scryptCb(pass, salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * kdf.N * kdf.r }, (err, key) =>
      err ? reject(new KeystoreError("KEYSTORE_UNSUPPORTED", "key derivation failed")) : resolve(key),
    ),
  );

const isPow2 = (n: number) => Number.isSafeInteger(n) && n > 0 && (n & (n - 1)) === 0;
function checkKdf(k: { N: number; r: number; p: number }) {
  if (!isPow2(k.N) || k.N < SCRYPT_MIN_N || k.N > SCRYPT_MAX_N || k.r !== 8 || k.p !== 1) {
    throw new KeystoreError("KEYSTORE_UNSUPPORTED", "unsupported key derivation parameters");
  }
}

const aad = (h: KeystoreHeader) =>
  Buffer.from(
    canonicalJson({
      format: h.format,
      version: h.version,
      network: h.network,
      genesisHashB64: h.genesisHashB64,
      address: h.address,
      kdf: h.kdf,
      cipher: { name: h.cipher.name, ivB64: h.cipher.ivB64 },
    }),
  );

/**
 * Encrypt a seed into a keystore object. The passphrase buffer is NOT zeroized here (the caller
 * owns it); the derived key is.
 */
export async function encryptSeed(seed: Buffer, passphrase: Buffer, kdf: { N: number } = SCRYPT_DEFAULT): Promise<KeystoreFile> {
  if (passphrase.length < MIN_PASSPHRASE_BYTES) throw new KeystoreError("KEYSTORE_WEAK_PASSPHRASE", "passphrase is too short");
  const params = { N: kdf.N, r: 8, p: 1 };
  checkKdf(params);
  const header: KeystoreHeader = {
    format: KEYSTORE_FORMAT,
    version: KEYSTORE_VERSION,
    network: TESTNET_CAIP2,
    genesisHashB64: TESTNET_GENESIS_HASH_B64,
    address: addressOfSeed(seed),
    kdf: { name: "scrypt", ...params, dkLen: 32, saltB64: randomBytes(16).toString("base64") },
    cipher: { name: "aes-256-gcm", ivB64: randomBytes(12).toString("base64") },
  };
  const key = await scrypt(passphrase, Buffer.from(header.kdf.saltB64, "base64"), params);
  try {
    const c = createCipheriv("aes-256-gcm", key, Buffer.from(header.cipher.ivB64, "base64"));
    c.setAAD(aad(header));
    const ct = Buffer.concat([c.update(seed), c.final()]);
    return { ...header, cipher: { ...header.cipher, tagB64: c.getAuthTag().toString("base64") }, ciphertextB64: ct.toString("base64") };
  } finally {
    key.fill(0);
  }
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const b64Field = (v: unknown, len: number): Buffer => {
  if (typeof v !== "string" || !B64.test(v)) throw new KeystoreError("KEYSTORE_CORRUPT", "keystore has an unexpected shape");
  const b = Buffer.from(v, "base64");
  if (b.length !== len || b.toString("base64") !== v) throw new KeystoreError("KEYSTORE_CORRUPT", "keystore has an unexpected shape");
  return b;
};

/** Structural validation of a parsed keystore (no secrets involved). */
export function parseKeystore(raw: unknown): KeystoreFile {
  const o = raw as KeystoreFile;
  if (!o || typeof o !== "object" || o.format !== KEYSTORE_FORMAT) throw new KeystoreError("KEYSTORE_CORRUPT", "not a payg keystore");
  if (o.version !== KEYSTORE_VERSION) throw new KeystoreError("KEYSTORE_UNSUPPORTED", "unsupported keystore version");
  if ((o.genesisHashB64 as string) === MAINNET_GENESIS_HASH_B64)
    throw new KeystoreError("KEYSTORE_WRONG_NETWORK", "MainNet keystores are refused");
  if (o.network !== TESTNET_CAIP2 || o.genesisHashB64 !== TESTNET_GENESIS_HASH_B64) {
    throw new KeystoreError("KEYSTORE_WRONG_NETWORK", "keystore is not for Algorand TestNet");
  }
  try {
    if (typeof o.address !== "string" || Address.fromString(o.address).toString() !== o.address) throw new Error("bad");
  } catch {
    throw new KeystoreError("KEYSTORE_CORRUPT", "keystore address is invalid");
  }
  if (o.kdf?.name !== "scrypt" || o.kdf.dkLen !== 32) throw new KeystoreError("KEYSTORE_UNSUPPORTED", "unsupported KDF");
  checkKdf(o.kdf);
  b64Field(o.kdf.saltB64, 16);
  if (o.cipher?.name !== "aes-256-gcm") throw new KeystoreError("KEYSTORE_UNSUPPORTED", "unsupported cipher");
  b64Field(o.cipher.ivB64, 12);
  b64Field(o.cipher.tagB64, 16);
  b64Field(o.ciphertextB64, 32);
  const allowed = new Set(["format", "version", "network", "genesisHashB64", "address", "kdf", "cipher", "ciphertextB64"]);
  if (Object.keys(o).some((k) => !allowed.has(k))) throw new KeystoreError("KEYSTORE_CORRUPT", "keystore has unknown fields");
  return o;
}

/**
 * Decrypt a keystore object to its seed. Wrong passphrase and any tampering both give
 * KEYSTORE_DECRYPT_FAILED. The derived key is zeroized; the caller must zeroize the returned seed.
 */
export async function decryptSeed(ks: KeystoreFile, passphrase: Buffer): Promise<Buffer> {
  const k = parseKeystore(ks);
  const key = await scrypt(passphrase, Buffer.from(k.kdf.saltB64, "base64"), k.kdf);
  let seed: Buffer;
  try {
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(k.cipher.ivB64, "base64"));
    d.setAAD(aad(k));
    d.setAuthTag(Buffer.from(k.cipher.tagB64, "base64"));
    seed = Buffer.concat([d.update(Buffer.from(k.ciphertextB64, "base64")), d.final()]);
  } catch {
    throw new KeystoreError("KEYSTORE_DECRYPT_FAILED", "keystore could not be decrypted (wrong passphrase or modified file)");
  } finally {
    key.fill(0);
  }
  if (seed.length !== 32 || addressOfSeed(seed) !== k.address) {
    seed.fill(0);
    throw new KeystoreError("KEYSTORE_CORRUPT", "decrypted key does not match the keystore address");
  }
  return seed;
}

/** Write a NEW keystore file: exclusive create, mode 0600, fsync. Never overwrites. */
export function writeKeystoreFile(path: string, ks: KeystoreFile): void {
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST")
      throw new KeystoreError("KEYSTORE_EXISTS", "a keystore already exists at this path");
    throw new KeystoreError("KEYSTORE_NOT_FOUND", "keystore file could not be created");
  }
  try {
    if ((fstatSync(fd).mode & 0o777) !== 0o600) throw new KeystoreError("KEYSTORE_PERMISSIONS", "keystore was not created with mode 0600");
    writeSync(fd, `${JSON.stringify(ks, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Read a keystore file after checking that it is a regular file owned by this user with no
 * group/other permission bits (world- or group-readable files are refused, not repaired).
 */
export function readKeystoreFile(path: string): KeystoreFile {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    throw new KeystoreError("KEYSTORE_NOT_FOUND", "keystore file could not be opened");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new KeystoreError("KEYSTORE_PERMISSIONS", "keystore is not a regular file");
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new KeystoreError("KEYSTORE_PERMISSIONS", "keystore is not owned by this user");
    }
    if ((st.mode & 0o077) !== 0)
      throw new KeystoreError("KEYSTORE_PERMISSIONS", "keystore is readable by other users; refusing (chmod 600)");
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(fd, "utf8"));
    } catch {
      throw new KeystoreError("KEYSTORE_CORRUPT", "keystore is not valid JSON");
    }
    return parseKeystore(parsed);
  } finally {
    closeSync(fd);
  }
}
