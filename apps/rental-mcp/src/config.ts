// Configuration for the local rental MCP. Read-only by default; reservation must be enabled
// explicitly. Non-loopback providers must use HTTPS.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export type Capability = "readonly" | "reserve";

export interface McpConfig {
  providerUrl: string; // normalized, no trailing slash
  home: string; // secrets directory
  capability: Capability;
  payer: string | null; // Algorand address declared on reservations (no signing in this phase)
  timeoutMs: number;
  recoverOnStart: boolean;
}

export class ConfigError extends Error {}

const LOOPBACK_V4 = /^127(?:\.\d{1,3}){3}$/;

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "[::1]" || h === "::1" || LOOPBACK_V4.test(h);
}

/** HTTPS required unless the host is loopback. No embedded credentials, query or fragment. */
export function normalizeProviderUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ConfigError("PAYG_PROVIDER_URL is not a valid URL");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new ConfigError("PAYG_PROVIDER_URL must be http(s)");
  if (u.protocol === "http:" && !isLoopbackHost(u.hostname)) {
    throw new ConfigError("PAYG_PROVIDER_URL must use https for non-loopback hosts");
  }
  if (u.username || u.password) throw new ConfigError("PAYG_PROVIDER_URL must not contain credentials");
  if (u.search || u.hash) throw new ConfigError("PAYG_PROVIDER_URL must not contain a query or fragment");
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const rawUrl = env.PAYG_PROVIDER_URL;
  if (!rawUrl) throw new ConfigError("PAYG_PROVIDER_URL is required");
  const providerUrl = normalizeProviderUrl(rawUrl);

  const capRaw = (env.PAYG_MCP_CAPABILITY ?? "readonly").trim();
  if (capRaw !== "readonly" && capRaw !== "reserve") throw new ConfigError("PAYG_MCP_CAPABILITY must be readonly or reserve");
  const capability: Capability = capRaw;

  const payer = env.PAYG_PAYER_ADDRESS?.trim() || null;
  if (payer !== null && !isValidAlgorandAddress(payer)) throw new ConfigError("PAYG_PAYER_ADDRESS is not a valid Algorand address");
  if (capability === "reserve" && payer === null) throw new ConfigError("PAYG_PAYER_ADDRESS is required when PAYG_MCP_CAPABILITY=reserve");

  const home = env.PAYG_RENTAL_HOME?.trim() || join(homedir(), ".payg-rental");
  if (!isAbsolute(home)) throw new ConfigError("PAYG_RENTAL_HOME must be an absolute path");

  const timeoutMs = env.PAYG_HTTP_TIMEOUT_MS ? Number(env.PAYG_HTTP_TIMEOUT_MS) : 10_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) {
    throw new ConfigError("PAYG_HTTP_TIMEOUT_MS must be an integer between 100 and 120000");
  }
  const recoverOnStart = (env.PAYG_RECOVER_ON_START ?? "true") !== "false";
  return { providerUrl, home, capability, payer, timeoutMs, recoverOnStart };
}
