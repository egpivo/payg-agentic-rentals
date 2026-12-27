// Identity and URL scheme on Workers (Task 015 CF-2, design §2.4). Runtime-neutral, no module-scope
// randomness (CF-0 F-1).
//
// - Tenant: base32(sha256(iss + "\n" + sub))[0..26], lowercase RFC 4648 alphabet. Computed only from
//   a validated identity (the OAuth token in CF-4), never from client input.
// - Canonical URLs: https://payg.internal/t/<tenant>/p/<id> (provider) and /t/<tenant>/d/<id>
//   (device). `payg.internal` is a reserved, never-resolved host used only as an identifier.
// - DO names: `<tenant>/<id>`.
// - Tenant confinement: a caller that knows its own tenant wraps its fetch with `tenantConfinedFetch`,
//   which refuses any URL outside its tenant before anything is forwarded and sets X-Payg-Tenant,
//   the header the router requires. Defence in depth inside one trust domain (design §2.4 item 4).
import { createHash } from "node:crypto";

export const INTERNAL_HOST = "payg.internal";
export const INTERNAL_ORIGIN = `https://${INTERNAL_HOST}`;
export const TENANT_HEADER = "X-Payg-Tenant";

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const TENANT_RE = /^[a-z2-7]{26}$/;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export type Role = "p" | "d";

/** Tenant id of one IdP principal (design §2.4 item 1). */
export function tenantOf(iss: string, sub: string): string {
  if (!iss || !sub) throw new Error("tenantOf: iss and sub are required");
  // The issuer is a URL and never contains a newline; refusing one keeps iss + "\n" + sub injective.
  if (iss.includes("\n")) throw new Error("tenantOf: iss must not contain a newline");
  const digest = createHash("sha256").update(`${iss}\n${sub}`).digest();
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of digest) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  return out.slice(0, 26);
}

export const isTenant = (t: unknown): t is string => typeof t === "string" && TENANT_RE.test(t);
export const isInstanceId = (id: unknown): id is string => typeof id === "string" && ID_RE.test(id);

/** `https://payg.internal/t/<tenant>/<role>/<id>` */
export function canonicalUrl(tenant: string, role: Role, id: string): string {
  if (!isTenant(tenant)) throw new Error("canonicalUrl: invalid tenant");
  if (!isInstanceId(id)) throw new Error("canonicalUrl: invalid id");
  return `${INTERNAL_ORIGIN}/t/${tenant}/${role}/${id}`;
}

export const doName = (tenant: string, id: string) => `${tenant}/${id}`;

export interface CanonicalTarget {
  tenant: string;
  role: Role;
  id: string;
  /** `/t/<tenant>/<role>/<id>` */
  prefix: string;
  /** The rest of the path, starting with "/" (or "" for the bare prefix). */
  rest: string;
}

/**
 * Parse a canonical URL. Anything else (another scheme or host, credentials, a port, a malformed
 * tenant or id, an encoded slash or dot segment in the prefix) is null.
 */
export function parseCanonical(input: string | URL): CanonicalTarget | null {
  let u: URL;
  try {
    u = typeof input === "string" ? new URL(input) : input;
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.hostname !== INTERNAL_HOST || u.port !== "" || u.username || u.password) return null;
  const m = /^\/t\/([^/]+)\/(p|d)\/([^/]+)(\/.*)?$/.exec(u.pathname);
  if (!m) return null;
  const [, tenant, role, id, rest = ""] = m;
  if (!isTenant(tenant) || !isInstanceId(id)) return null;
  return { tenant, role: role as Role, id, prefix: `/t/${tenant}/${role}/${id}`, rest };
}

export type FetchFn = (input: string | Request | URL, init?: RequestInit) => Promise<Response>;

export class TenantConfinementError extends Error {
  readonly code = "TENANT_CONFINEMENT";
}

/**
 * Wrap `inner` (normally the ROUTER binding's fetch) for a caller whose own tenant is `tenant`.
 * Refuses, before forwarding, every URL that is not a canonical URL of that tenant; sets the
 * X-Payg-Tenant header from the caller's own tenant (any header supplied by the caller is replaced).
 */
export function tenantConfinedFetch(tenant: string, inner: FetchFn): FetchFn {
  if (!isTenant(tenant)) throw new Error("tenantConfinedFetch: invalid tenant");
  return async (input, init) => {
    const req = new Request(input as any, init);
    const target = parseCanonical(req.url);
    if (!target) throw new TenantConfinementError("refused: not a canonical payg.internal URL");
    if (target.tenant !== tenant) throw new TenantConfinementError("refused: URL belongs to another tenant");
    const headers = new Headers(req.headers);
    headers.set(TENANT_HEADER, tenant);
    return inner(new Request(req, { headers }));
  };
}
