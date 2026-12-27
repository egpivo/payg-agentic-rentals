// Renter identity, scopes and the per-renter sealing key on the hosted MCP (Task 015 CF-4; design
// §2.4 item 1, §3.2, §3.4, §3.6 condition 2; D-7(a), D-11(a)). Runtime-neutral; no module-scope
// randomness (CF-0 F-1).
//
// - Renter identity = `<tenant>/<profile>` (the RenterDO name). The tenant comes only from the
//   validated OAuth grant (computed at the IdP callback from iss/sub); the profile is chosen on the
//   consent screen and recorded in the grant: `demo` when `rentals:reserve` is granted, else
//   `readonly`. Client input, headers and tool arguments never name either.
// - Scopes (no scope ever enables live payments): `rentals:read`, `rentals:reserve` (implies read).
//   They are re-evaluated on every call (design §3.1 "Scopes per call").
// - Sealing key of the renter's MOCK key: HKDF-SHA256(RENTER_SEAL_SECRET, salt, `<tenant>/<profile>`).
//   RENTER_SEAL_SECRET is a Worker secret binding (locally a random value in a git-ignored
//   .dev.vars; random per run in tests). It is never a literal, never stored, logged or returned.
import { hkdfSync } from "node:crypto";
import { isTenant } from "../identity.ts";
import { MIN_MASTER_LENGTH } from "../secrets.ts";

export const SCOPE_READ = "rentals:read";
export const SCOPE_RESERVE = "rentals:reserve";
export const SCOPES_SUPPORTED = [SCOPE_READ, SCOPE_RESERVE] as const;
/**
 * CF-5 (design §3.2 scopes table, D-10(a)): the dashboard API scope. Granted ONLY to the first-party
 * dashboard client (never to a registered MCP client, never together with a rental scope) and not
 * advertised in the server metadata (RFC 8414 §2 allows a server to omit supported scope values).
 */
export const SCOPE_DASHBOARD = "dashboard:read";

export type Profile = "demo" | "readonly";
export type Capability = "readonly" | "reserve";

export const PROFILES: readonly Profile[] = ["demo", "readonly"];
export const isProfile = (p: unknown): p is Profile => p === "demo" || p === "readonly";

/** The profile recorded in a grant with these (approved) scopes. */
export const profileFor = (scopes: readonly string[]): Profile => (scopes.includes(SCOPE_RESERVE) ? "demo" : "readonly");

/** Normalize approved scopes: only supported ones; `rentals:reserve` implies `rentals:read`. */
export function grantScopes(requested: readonly string[]): string[] {
  const s = new Set(requested.filter((x) => (SCOPES_SUPPORTED as readonly string[]).includes(x)));
  if (s.has(SCOPE_RESERVE)) s.add(SCOPE_READ);
  return SCOPES_SUPPORTED.filter((x) => s.has(x));
}

/**
 * The capability of ONE call: the token's current scopes, capped by the renter's profile (a
 * `readonly` renter never gets write tools). null = no rental scope at all (refused).
 */
export function capabilityFor(profile: Profile, scopes: readonly string[]): Capability | null {
  if (profile === "demo" && scopes.includes(SCOPE_RESERVE)) return "reserve";
  if (scopes.includes(SCOPE_READ) || scopes.includes(SCOPE_RESERVE)) return "readonly";
  return null;
}

export const renterName = (tenant: string, profile: Profile) => {
  if (!isTenant(tenant) || !isProfile(profile)) throw new Error("renterName: invalid tenant or profile");
  return `${tenant}/${profile}`;
};

export function parseRenterName(name: unknown): { tenant: string; profile: Profile } | null {
  const m = typeof name === "string" ? /^([^/]+)\/([^/]+)$/.exec(name) : null;
  return m && isTenant(m[1]) && isProfile(m[2]) ? { tenant: m[1], profile: m[2] } : null;
}

export class RenterRefusedError extends Error {
  constructor(
    readonly code: "RENTER_SEAL_SECRET_MISSING" | "LIVE_MODE_NOT_AUTHORIZED" | "SETTLEMENT_URL_NOT_ALLOWED" | "CONFIG_INVALID",
    message: string,
  ) {
    super(message);
  }
}

const SEAL_SALT = "payg/cf4/renter-mock-key/v1";

/** Refuse a missing or short RENTER_SEAL_SECRET (fail closed, no fallback). */
export function requireRenterSealSecret(value: unknown): string {
  if (typeof value !== "string" || value.length < MIN_MASTER_LENGTH)
    throw new RenterRefusedError(
      "RENTER_SEAL_SECRET_MISSING",
      `RENTER_SEAL_SECRET must be a Worker secret of at least ${MIN_MASTER_LENGTH} characters`,
    );
  return value;
}

/** The 32-byte AES-256-GCM key that seals one renter's MOCK key. */
export function renterSealKey(secret: unknown, renter: string): Buffer {
  if (!parseRenterName(renter)) throw new Error("renterSealKey: invalid renter");
  return Buffer.from(hkdfSync("sha256", requireRenterSealSecret(secret), SEAL_SALT, renter, 32));
}

/** GCM additional data: binds a sealed blob to its renter identity. */
export const renterSealAad = (renter: string) => `payg-renter-mock-key:${renter}`;

/**
 * The live/TestNet settings of the Node MCP (rental-mcp/src/config.ts), which must never reach the
 * hosted MCP (D-2 condition 1). Checked in addition to `assertMockOnlyEnv` (fetch-guard.ts).
 */
const MCP_LIVE_KEYS = ["PAYG_LIVE_ACK", "PAYG_KEYSTORE", "PAYG_UNLOCK_FD", "PAYG_UNLOCK_FIFO", "PAYG_PAYER_ADDRESS"];
const MCP_URL_KEYS = ["PAYG_ALGOD_URL", "PAYG_INDEXER_URL", "PAYG_FACILITATOR_URL", "PAYG_PROVIDER_URL", "PAYG_DEVICE_URL"];

export function assertHostedMcpMockOnly(env: Record<string, unknown>): void {
  for (const k of MCP_URL_KEYS)
    if (env[k] !== undefined) throw new RenterRefusedError("SETTLEMENT_URL_NOT_ALLOWED", `${k} is not allowed in the hosted MCP`);
  for (const k of MCP_LIVE_KEYS)
    if (env[k] !== undefined) throw new RenterRefusedError("LIVE_MODE_NOT_AUTHORIZED", `${k} is not allowed: the hosted MCP is MOCK only`);
}
