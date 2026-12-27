// The dashboard's first-party session (Task 015 CF-5, design §3.2 "Dashboard session", D-10(a)).
// Runtime-neutral (node:crypto under nodejs_compat); no module-scope randomness (CF-0 F-1).
//
// Two signed, HttpOnly, Secure, host-only (`__Host-`) cookies, both HMAC-SHA256 with keys derived
// (HKDF, separate info per cookie) from the DASHBOARD_SESSION_SECRET Worker secret:
// - `__Host-payg_session`: {tenant, profile, exp}. SameSite=Strict. It holds no token and no secret:
//   only the tenant (computed by payg-mcp from the IdP's iss/sub) and the selected profile.
// - `__Host-payg_login`: the sign-in transaction {state, PKCE verifier, exp}, 10 minutes, single
//   use. SameSite=Lax, because the authorization server redirects back to /callback as a top-level
//   cross-site navigation (a Strict cookie would not be sent with it).
// A cookie is valid only with a correct MAC, an unexpired `exp`, the expected version and kind, and
// a well-formed body; anything else is "no session".
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { isTenant } from "../identity.ts";

export const SESSION_COOKIE = "__Host-payg_session";
export const LOGIN_COOKIE = "__Host-payg_login";
export const SESSION_TTL_SEC = 3600;
export const LOGIN_TTL_SEC = 600;
export const MIN_SECRET_LENGTH = 32;

const SALT = "payg/cf5/dashboard-cookie/v1";

export class DashboardConfigError extends Error {
  readonly code = "DASHBOARD_SESSION_SECRET_MISSING";
}

export function requireSessionSecret(v: unknown): string {
  if (typeof v !== "string" || v.length < MIN_SECRET_LENGTH)
    throw new DashboardConfigError(`DASHBOARD_SESSION_SECRET must be a Worker secret of at least ${MIN_SECRET_LENGTH} characters`);
  return v;
}

type Kind = "session" | "login";
const key = (secret: string, kind: Kind) => Buffer.from(hkdfSync("sha256", requireSessionSecret(secret), SALT, kind, 32));
const mac = (secret: string, kind: Kind, body: string) =>
  createHmac("sha256", key(secret, kind)).update(`v1.${kind}.${body}`).digest("base64url");

function seal(secret: string, kind: Kind, value: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(value)).toString("base64url");
  return `v1.${body}.${mac(secret, kind, body)}`;
}

function open(secret: string, kind: Kind, cookie: string | null, nowSec: number): Record<string, unknown> | null {
  if (!cookie) return null;
  const parts = cookie.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const want = Buffer.from(mac(secret, kind, parts[1]));
  const got = Buffer.from(parts[2]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || typeof v.exp !== "number" || v.exp <= nowSec) return null;
  return v;
}

export interface Session {
  tenant: string;
  profile: "demo" | "readonly";
  exp: number;
}

export function sealSession(secret: string, s: Session): string {
  return seal(secret, "session", { t: s.tenant, p: s.profile, exp: s.exp });
}

export function openSession(secret: string, cookie: string | null, nowSec: number): Session | null {
  const v = open(secret, "session", cookie, nowSec);
  if (!v || !isTenant(v.t) || (v.p !== "demo" && v.p !== "readonly")) return null;
  return { tenant: v.t, profile: v.p, exp: v.exp as number };
}

export interface LoginTxn {
  state: string;
  verifier: string;
  exp: number;
}

/** A new sign-in transaction: random state and PKCE verifier (RFC 7636, 43 chars), S256 challenge. */
export function newLogin(nowSec: number): LoginTxn & { challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return {
    state: randomBytes(24).toString("base64url"),
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
    exp: nowSec + LOGIN_TTL_SEC,
  };
}

export const sealLogin = (secret: string, l: LoginTxn) => seal(secret, "login", { s: l.state, v: l.verifier, exp: l.exp });

export function openLogin(secret: string, cookie: string | null, nowSec: number): LoginTxn | null {
  const v = open(secret, "login", cookie, nowSec);
  if (!v || typeof v.s !== "string" || typeof v.v !== "string" || !/^[A-Za-z0-9_-]{43,128}$/.test(v.v)) return null;
  return { state: v.s, verifier: v.v, exp: v.exp as number };
}

/** Constant-time string equality (state check). */
export function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The value of one cookie in a Cookie header (first match), or null. */
export function cookieValue(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export const setCookie = (name: string, value: string, maxAge: number, sameSite: "Strict" | "Lax") =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=${sameSite}`;
export const clearCookie = (name: string, sameSite: "Strict" | "Lax") =>
  `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=${sameSite}`;
