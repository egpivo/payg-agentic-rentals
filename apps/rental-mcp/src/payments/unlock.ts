// Operator unlock (Task 005.5, module 2).
//
// Unlocking is an explicit operator action: the passphrase comes from an interactive TTY prompt
// (no echo) or from a file descriptor the operator's CLI opened (e.g. `3<secret-file` or a pipe).
// There is deliberately NO environment-variable, argv or config-file path for the passphrase, and
// nothing here writes it anywhere.
//
// UnlockedKey holds the 32-byte seed in one Buffer allocated outside Node's shared pool. lock()
// overwrites it with zeros and drops it; after that every sign() refuses.
//
// Limitations (documented in docs/architecture/payment-authorization.md §6f):
// - JavaScript cannot guarantee zeroization: V8 may have copied bytes (GC moves, string
//   conversions inside node:crypto, the KeyObject created per signature which cannot be wiped).
//   Zeroization reduces, it does not eliminate, the window in which a heap dump reveals the key.
// - The key lives in the same OS process as the MCP server. A same-user attacker who can attach
//   a debugger or read process memory can extract it. A separate signer process/HSM is future work.
// - The passphrase buffer is zeroized after the KDF; the TTY layer may keep its own copies.

import { sign as cryptoSign } from "node:crypto";
import { readSync } from "node:fs";
import { decryptSeed, ed25519KeyFromSeed, KeystoreError, readKeystoreFile } from "./keystore.ts";

export class UnlockedKey {
  #seed: Buffer | null;
  constructor(
    seed: Buffer,
    readonly address: string,
  ) {
    // Own, unpooled copy; the caller's buffer is wiped so only one copy is live.
    this.#seed = Buffer.alloc(32);
    seed.copy(this.#seed);
    seed.fill(0);
  }
  get locked() {
    return this.#seed === null;
  }
  /** Ed25519 signature over `message`. Throws KEYSTORE_LOCKED-style error when locked. */
  signMessage(message: Buffer): Uint8Array {
    if (!this.#seed) throw new KeyLockedError();
    return new Uint8Array(cryptoSign(null, message, ed25519KeyFromSeed(this.#seed)));
  }
  /** Zeroize and drop the key. Idempotent. */
  lock(): void {
    this.#seed?.fill(0);
    this.#seed = null;
  }
  /** Never serialize key material (JSON.stringify, util.inspect, structured logs). */
  toJSON() {
    return { address: this.address, locked: this.locked };
  }
  [Symbol.for("nodejs.util.inspect.custom")]() {
    return `UnlockedKey(${this.address}, ${this.locked ? "locked" : "unlocked"})`;
  }
}

export class KeyLockedError extends Error {
  override readonly name = "KeyLockedError";
  constructor() {
    super("signing key is locked");
  }
}

/**
 * Unlock a keystore file. The passphrase buffer is zeroized before returning (success or not).
 * Errors are KeystoreError with fixed messages.
 */
export async function unlockKeystore(path: string, passphrase: Buffer): Promise<UnlockedKey> {
  try {
    const ks = readKeystoreFile(path);
    const seed = await decryptSeed(ks, passphrase);
    return new UnlockedKey(seed, ks.address);
  } finally {
    passphrase.fill(0);
  }
}

const MAX_PASSPHRASE_BYTES = 1024;

/** Strip one trailing "\n" or "\r\n" in place (returns a view). */
const chomp = (b: Buffer) => {
  let n = b.length;
  if (n > 0 && b[n - 1] === 0x0a) n--;
  if (n > 0 && b[n - 1] === 0x0d) n--;
  return b.subarray(0, n);
};

/**
 * Read a passphrase from an already-open file descriptor (operator-provided: `--passphrase-fd N`).
 * Reads up to EOF or the first newline. Returns an unpooled buffer the caller must zeroize.
 */
export function readPassphraseFromFd(fd: number): Buffer {
  if (!Number.isInteger(fd) || fd < 0) throw new KeystoreError("KEYSTORE_WEAK_PASSPHRASE", "invalid passphrase file descriptor");
  const buf = Buffer.alloc(MAX_PASSPHRASE_BYTES + 2);
  let len = 0;
  for (;;) {
    let n: number;
    try {
      n = readSync(fd, buf, len, buf.length - len, null);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EAGAIN") continue;
      buf.fill(0);
      throw new KeystoreError("KEYSTORE_WEAK_PASSPHRASE", "passphrase could not be read");
    }
    if (n === 0) break;
    len += n;
    if (buf.subarray(0, len).includes(0x0a) || len >= buf.length) break;
  }
  const nl = buf.subarray(0, len).indexOf(0x0a);
  const view = chomp(buf.subarray(0, nl >= 0 ? nl + 1 : len));
  if (view.length > MAX_PASSPHRASE_BYTES) {
    buf.fill(0);
    throw new KeystoreError("KEYSTORE_WEAK_PASSPHRASE", "passphrase is too long");
  }
  const out = Buffer.alloc(view.length);
  view.copy(out);
  buf.fill(0);
  return out;
}

/**
 * Interactive prompt on a TTY with echo disabled. Refuses when stdin is not a TTY (use
 * --passphrase-fd instead). The prompt text goes to stderr; nothing typed is echoed.
 */
export async function promptPassphrase(prompt: string): Promise<Buffer> {
  const stdin = process.stdin;
  if (!stdin.isTTY) throw new KeystoreError("KEYSTORE_WEAK_PASSPHRASE", "no TTY for an interactive passphrase prompt; use --passphrase-fd");
  process.stderr.write(prompt);
  const buf = Buffer.alloc(MAX_PASSPHRASE_BYTES);
  let len = 0;
  stdin.setRawMode(true);
  stdin.resume();
  try {
    await new Promise<void>((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        for (const c of chunk) {
          if (c === 0x0d || c === 0x0a) {
            stdin.off("data", onData);
            return resolve();
          }
          if (c === 0x03) {
            stdin.off("data", onData);
            return reject(new KeystoreError("KEYSTORE_WEAK_PASSPHRASE", "cancelled"));
          }
          if (c === 0x7f || c === 0x08) len = Math.max(0, len - 1);
          else if (len < buf.length) buf[len++] = c;
        }
        chunk.fill(0);
      };
      stdin.on("data", onData);
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
    process.stderr.write("\n");
  }
  const out = Buffer.alloc(len);
  buf.copy(out, 0, 0, len);
  buf.fill(0);
  return out;
}
