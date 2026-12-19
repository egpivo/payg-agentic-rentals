// Secrets at rest for the Composite Provider orchestration DB (C3-P2-3).
//
// Component renterKeys, component access tokens, the withheld customer token and the MOCK payer
// key must stay RECOVERABLE (they are sent to component providers / customers later), so they
// cannot be hashed: they are sealed with AES-256-GCM under a key read from a 0600 key file (never
// from an env var). Each value is bound to its row and column through the GCM additional data, so
// a sealed value copied into another row or column does not open.
//
// Files holding secrets (the SQLite DB, its -wal/-shm and the key file) are created 0600; an
// existing file readable or writable by group/other is refused at startup (InsecureFileError).
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, openSync, readFileSync, statSync, writeSync } from "node:fs";

export class InsecureFileError extends Error {}
export class SecretKeyError extends Error {}

const PREFIX = "enc:v1:";

/** Throws when `path` exists and any group/other permission bit is set. */
export function assertPrivateFile(path: string): void {
  if (!existsSync(path)) return;
  const mode = statSync(path).mode & 0o777;
  if ((mode & 0o077) !== 0)
    throw new InsecureFileError(
      `${path} has mode ${mode.toString(8).padStart(4, "0")}: it holds secrets and must not be accessible by group/other (chmod 600)`,
    );
}

/** Create `path` empty with mode 0600 if missing (O_EXCL, so the mode is never widened by a race). */
export function createPrivateFile(path: string): void {
  if (existsSync(path)) return;
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  chmodSync(path, 0o600); // umask can only narrow, but be explicit
}

/** Read (or create, 0600) a 32-byte key file holding base64 or hex. */
export function loadOrCreateKeyFile(path: string): Buffer {
  if (!existsSync(path)) {
    const key = randomBytes(32);
    let fd: number;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      return loadOrCreateKeyFile(path);
    }
    try {
      writeSync(fd, `${key.toString("base64")}\n`);
    } finally {
      closeSync(fd);
    }
    chmodSync(path, 0o600);
    return key;
  }
  assertPrivateFile(path);
  const raw = readFileSync(path, "utf8").trim();
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new SecretKeyError(`${path}: secrets key must be 32 bytes (base64 or hex)`);
  return key;
}

export class SecretBox {
  private readonly key: Buffer;
  constructor(key: Buffer) {
    if (key.length !== 32) throw new SecretKeyError("secrets key must be 32 bytes");
    this.key = Buffer.from(key);
  }

  static isSealed(v: string | null | undefined): boolean {
    return typeof v === "string" && v.startsWith(PREFIX);
  }

  seal(plain: string, aad: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return `${PREFIX}${iv.toString("base64url")}.${c.getAuthTag().toString("base64url")}.${ct.toString("base64url")}`;
  }

  open(sealed: string, aad: string): string {
    if (!SecretBox.isSealed(sealed)) throw new SecretKeyError("value is not sealed");
    const [iv, tag, ct] = sealed.slice(PREFIX.length).split(".");
    try {
      const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64url"));
      d.setAAD(Buffer.from(aad));
      d.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
    } catch {
      throw new SecretKeyError("cannot open sealed value (wrong secrets key or tampered row)");
    }
  }
}
