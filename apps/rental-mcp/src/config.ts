// Configuration for the local rental MCP. Read-only by default; reservation must be enabled
// explicitly. Non-loopback providers must use HTTPS.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { checkLiveAck } from "@payg/rental-domain";

export type Capability = "readonly" | "reserve";
/**
 * Task 010.1 (Gate D1): explicit payment runtime mode, no default.
 * - mock: ephemeral in-memory signing key, mock chain parameters, loopback-only network.
 * - live: Algorand TestNet only (Task 014A). Refused (LIVE_MODE_NOT_AUTHORIZED) unless PAYG_LIVE_ACK
 *         carries the Gate E1 ack of the approved procedure; the key comes from an operator-unlocked
 *         keystore (TTY or fd), never from the environment.
 */
export type PaymentMode = "mock" | "live";

/** Live (TestNet) settings; present only when paymentMode is "live". */
export interface LiveSettings {
  algodUrl: string;
  indexerUrl: string;
  /** Absolute path of the encrypted keystore (payments/keystore.ts). Never a key. */
  keystorePath: string;
  /** Declared payer; must equal the unlocked keystore's address. */
  payerAddress: string;
  /**
   * Where the operator delivers the keystore passphrase. The MCP speaks JSON-RPC on stdin, so there
   * is no interactive prompt: exactly one of an inherited fd (wrapper-launched) or a FIFO path the
   * operator writes to from another terminal. Never the passphrase itself in env/argv/config.
   */
  unlock: { kind: "fd"; fd: number } | { kind: "fifo"; path: string };
}

export interface McpConfig {
  providerUrl: string; // normalized, no trailing slash
  home: string; // secrets directory
  capability: Capability;
  /** Declared payer. In mock mode this is null here and set by main.ts to the ephemeral mock key's address. */
  payer: string | null;
  paymentMode: PaymentMode;
  /** Device endpoint (loopback in mock mode); required for the lifecycle tools (capability reserve). */
  deviceUrl: string | null;
  timeoutMs: number;
  recoverOnStart: boolean;
  live?: LiveSettings;
}

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly code = "CONFIG_INVALID",
  ) {
    super(message);
  }
}

const LOOPBACK_V4 = /^127(?:\.\d{1,3}){3}$/;

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "[::1]" || h === "::1" || LOOPBACK_V4.test(h);
}

/** HTTPS required unless the host is loopback. No embedded credentials, query or fragment. */
export function normalizeProviderUrl(raw: string, name = "PAYG_PROVIDER_URL"): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError(`${name} is not a valid URL`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new ConfigError(`${name} must be http(s)`);
  if (u.protocol === "http:" && !isLoopbackHost(u.hostname)) {
    throw new ConfigError(`${name} must use https for non-loopback hosts`);
  }
  if (u.username || u.password) throw new ConfigError(`${name} must not contain credentials`);
  if (u.search || u.hash) throw new ConfigError(`${name} must not contain a query or fragment`);
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** Algorand address: base32(32-byte public key ‖ last 4 bytes of SHA-512/256(public key)). */
export function isValidAlgorandAddress(a: string): boolean {
  if (!/^[A-Z2-7]{58}$/.test(a)) return false;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of a) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (out.length !== 36) return false;
  const pk = Buffer.from(out.slice(0, 32));
  const sum = createHash("sha512-256").update(pk).digest().subarray(28);
  return sum.equals(Buffer.from(out.slice(32)));
}

/**
 * PAYG_PAYMENT_MODE: required, no default. live additionally needs PAYG_LIVE_ACK = GATE_E1_ACK
 * (packages/rental-domain/src/gate-e1.ts); without it live is refused (LIVE_MODE_NOT_AUTHORIZED).
 */
export function parsePaymentMode(raw: string | undefined, liveAck?: string): PaymentMode {
  const v = raw?.trim();
  if (!v) throw new ConfigError("PAYG_PAYMENT_MODE is required (mock|live); there is no default", "PAYMENT_MODE_REQUIRED");
  if (v === "live") {
    const ack = checkLiveAck(liveAck);
    if (!ack.ok)
      throw new ConfigError(
        `PAYG_PAYMENT_MODE=live is not authorized (${ack.code}): live payments require the Gate E1 ack of the approved procedure`,
        "LIVE_MODE_NOT_AUTHORIZED",
      );
    return "live";
  }
  if (v !== "mock") throw new ConfigError("PAYG_PAYMENT_MODE must be mock or live", "PAYMENT_MODE_INVALID");
  return v;
}

/** https only, a public host (never loopback: a TestNet node is never local), no credentials/query. */
function liveEndpoint(raw: string | undefined, name: string): string {
  const v = raw?.trim();
  if (!v) throw new ConfigError(`${name} is required in live mode (there is no default)`, `${name}_REQUIRED`);
  const n = normalizeProviderUrl(v, name);
  if (!n.startsWith("https://")) throw new ConfigError(`${name} must use https`, `${name}_NOT_HTTPS`);
  return n;
}

function loadLive(env: NodeJS.ProcessEnv): LiveSettings {
  const algodUrl = liveEndpoint(env.PAYG_ALGOD_URL, "PAYG_ALGOD_URL");
  const indexerUrl = liveEndpoint(env.PAYG_INDEXER_URL, "PAYG_INDEXER_URL");
  const keystorePath = env.PAYG_KEYSTORE?.trim() ?? "";
  if (!keystorePath || !isAbsolute(keystorePath))
    throw new ConfigError("PAYG_KEYSTORE must be the absolute path of the encrypted keystore", "KEYSTORE_PATH_REQUIRED");
  const payerAddress = env.PAYG_PAYER_ADDRESS?.trim() ?? "";
  if (!isValidAlgorandAddress(payerAddress))
    throw new ConfigError("PAYG_PAYER_ADDRESS must be the keystore's Algorand address in live mode", "PAYER_ADDRESS_REQUIRED");
  const fdRaw = env.PAYG_UNLOCK_FD?.trim();
  const fifo = env.PAYG_UNLOCK_FIFO?.trim();
  if (fdRaw && fifo) throw new ConfigError("set only one of PAYG_UNLOCK_FD and PAYG_UNLOCK_FIFO", "UNLOCK_CHANNEL_AMBIGUOUS");
  let unlock: LiveSettings["unlock"];
  if (fdRaw) {
    const n = Number(fdRaw);
    if (!/^\d+$/.test(fdRaw) || n < 3 || n > 1024) throw new ConfigError("PAYG_UNLOCK_FD must be an integer fd >= 3", "UNLOCK_FD_INVALID");
    unlock = { kind: "fd", fd: n };
  } else if (fifo) {
    if (!isAbsolute(fifo)) throw new ConfigError("PAYG_UNLOCK_FIFO must be an absolute path", "UNLOCK_FIFO_INVALID");
    unlock = { kind: "fifo", path: fifo };
  } else {
    throw new ConfigError("live mode needs PAYG_UNLOCK_FD or PAYG_UNLOCK_FIFO (operator passphrase channel)", "UNLOCK_CHANNEL_REQUIRED");
  }
  return { algodUrl, indexerUrl, keystorePath, payerAddress, unlock };
}

const hostOf = (normalized: string) => new URL(normalized).hostname;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  // The mode is checked first: nothing else is read without an explicit, authorized mode.
  const paymentMode = parsePaymentMode(env.PAYG_PAYMENT_MODE, env.PAYG_LIVE_ACK);

  const rawUrl = env.PAYG_PROVIDER_URL;
  if (!rawUrl) throw new ConfigError("PAYG_PROVIDER_URL is required");
  const providerUrl = normalizeProviderUrl(rawUrl);
  // Mock mode never talks to anything but loopback services. The live TestNet slice (Task 014A)
  // keeps the provider and device on the operator's machine too: only algod/indexer are remote.
  if (!isLoopbackHost(hostOf(providerUrl)))
    throw new ConfigError(`PAYG_PROVIDER_URL must be a loopback URL in ${paymentMode} payment mode`, "PROVIDER_NOT_LOOPBACK");

  const capRaw = (env.PAYG_MCP_CAPABILITY ?? "readonly").trim();
  if (capRaw !== "readonly" && capRaw !== "reserve") throw new ConfigError("PAYG_MCP_CAPABILITY must be readonly or reserve");
  const capability: Capability = capRaw;

  // In mock mode the payer is the ephemeral mock key's address (set by main.ts); a declared
  // address could never match it, so it is refused rather than silently ignored.
  if (paymentMode === "mock" && env.PAYG_PAYER_ADDRESS?.trim())
    throw new ConfigError(
      "PAYG_PAYER_ADDRESS must not be set in mock payment mode: the payer is the ephemeral mock signing key",
      "PAYER_ADDRESS_NOT_ALLOWED",
    );

  let deviceUrl: string | null = null;
  if (capability === "reserve") {
    const rawDevice = env.PAYG_DEVICE_URL?.trim();
    if (!rawDevice) throw new ConfigError("PAYG_DEVICE_URL is required when PAYG_MCP_CAPABILITY=reserve", "DEVICE_URL_REQUIRED");
    deviceUrl = normalizeProviderUrl(rawDevice, "PAYG_DEVICE_URL");
    if (!isLoopbackHost(hostOf(deviceUrl)))
      throw new ConfigError(`PAYG_DEVICE_URL must be a loopback URL in ${paymentMode} payment mode`, "DEVICE_NOT_LOOPBACK");
  }

  // PAYG_MCP_HOME holds the secrets store, the payment journal and policy.json.
  // PAYG_RENTAL_HOME is the older name and still accepted.
  const home = env.PAYG_MCP_HOME?.trim() || env.PAYG_RENTAL_HOME?.trim() || join(homedir(), ".payg-rental");
  if (!isAbsolute(home)) throw new ConfigError("PAYG_MCP_HOME must be an absolute path");

  const timeoutMs = env.PAYG_HTTP_TIMEOUT_MS ? Number(env.PAYG_HTTP_TIMEOUT_MS) : 10_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) {
    throw new ConfigError("PAYG_HTTP_TIMEOUT_MS must be an integer between 100 and 120000");
  }
  const recoverOnStart = (env.PAYG_RECOVER_ON_START ?? "true") !== "false";
  if (paymentMode === "live") {
    // Live signing exists only for the full lifecycle; a read-only live MCP has nothing to sign.
    if (capability !== "reserve") throw new ConfigError("live mode requires PAYG_MCP_CAPABILITY=reserve", "LIVE_REQUIRES_RESERVE");
    const live = loadLive(env);
    return { providerUrl, home, capability, payer: live.payerAddress, paymentMode, deviceUrl, timeoutMs, recoverOnStart, live };
  }
  return { providerUrl, home, capability, payer: null, paymentMode, deviceUrl, timeoutMs, recoverOnStart };
}
