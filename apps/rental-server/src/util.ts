import { createHash, randomBytes, randomUUID } from "node:crypto";

export type Clock = () => number; // unix seconds
export const systemClock: Clock = () => Math.floor(Date.now() / 1000);

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const newSecret = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;
export const newId = (prefix: string) => `${prefix}_${randomUUID()}`;

export interface HttpResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}
export const ok = (status: number, body: unknown, headers?: Record<string, string>): HttpResult => ({
  status,
  body,
  headers,
});
export const fail = (status: number, code: string, message?: string, details?: object): HttpResult => ({
  status,
  body: { error: code, message: message ?? code, ...details },
});

const SENSITIVE = /token|key|secret|signature|authorization|payload|password|mnemonic/i;

/** Structured logger. Values under sensitive keys are always redacted. */
export interface Logger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
}
export function redact(fields: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = SENSITIVE.test(k) ? "[redacted]" : v;
  }
  return out;
}
export function jsonLogger(write: (line: string) => void = (l) => process.stdout.write(`${l}\n`)): Logger {
  const emit = (level: string, event: string, fields?: Record<string, unknown>) =>
    write(JSON.stringify({ t: new Date().toISOString(), level, event, ...redact(fields) }));
  return { info: (e, f) => emit("info", e, f), warn: (e, f) => emit("warn", e, f) };
}
export const silentLogger: Logger = { info() {}, warn() {} };
