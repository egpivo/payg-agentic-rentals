// payg-staging (Task 015 CF-6W, docs/operations/cf6w-workers-deploy.md): the ONE deployable Worker of
// the MOCK staging environment at https://payg.egpivo.dev, behind Cloudflare Access.
//
// What the script is:
// - The CF-2/CF-3 provider side, unchanged: ProviderDO, CompositeDO, DeviceDO and MockFacilitatorDO,
//   and the role entrypoints Router, ProviderEntry, ProviderInternal, CompositeEntry, DeviceEntry and
//   MockFacilitator, re-exported here. Every binding between roles is a service binding of this script
//   to itself (staging-layout.ts), so the code paths are the ones the CF-2/CF-3 tests run.
// - A read-only front (the default export) for the browser. It is the only HTTP surface:
//   - GET only (HEAD and every other method 405, Allow: GET); the Host must be PUBLIC_ORIGIN; a
//     cross-origin Origin is 403; same security headers as the CF-5 dashboard; no CORS header ever.
//   - Cloudflare Access is the sign-in. The front additionally requires the Access headers on every
//     request (Cf-Access-Jwt-Assertion, Cf-Access-Authenticated-User-Email) and an e-mail on the
//     ACCESS_ALLOWED_EMAILS list; otherwise 403. Honest limit: the JWT signature is NOT verified here
//     (that needs the team's JWKS over the network, which the fetch guard refuses). The guarantee is
//     that the only route to this script is the custom domain, which Access protects (workers.dev and
//     preview URLs are off). Defence in depth, not a second authentication.
//   - The dashboard's static files (Workers Static Assets, run_worker_first, fixed allow-list).
//   - `/api/*`: the dashboard's GET routes answer `RENTER_NOT_FOUND` (MOCK envelope). There is no
//     renter here: the remote MCP (payg-mcp, RenterDO, OAuth) is not part of this deployment, so no
//     rental can be created and nothing is read from a renter.
//   - `/healthz`: a read of every primitive's and composite's catalogue through the router, as a fixed
//     probe tenant, plus the mock facilitator's `supported` answer. It creates no rental and no payment.
//   - Everything else, including every remote MCP / OAuth path (/mcp, /authorize, /token, /register,
//     /.well-known/oauth-*, /login, /callback), is 404.
// - MOCK only: the env must say PAYG_DEPLOY_ENV=staging and PAYG_PAYMENT_MODE=mock; any live, settlement
//   URL, signer or remote MCP setting, or a missing/short secret, refuses every request (503 + code).
//   The fetch guard refuses every URL fetch at module load; the only outbound paths are the self
//   service bindings and ASSETS.
import type { Fetcher, Stub } from "cloudflare:workers";
import { assertMockOnlyEnv, installFetchGuard, refusalResponse } from "../fetch-guard.ts";
import { canonicalUrl, tenantConfinedFetch, tenantOf } from "../identity.ts";
import { assertHostedMcpMockOnly } from "../mcp/renter-identity.ts";
import type MockFacilitator from "../mock-facilitator-worker.ts";
import { requireMaster } from "../secrets.ts";
import { COMPOSITES, PROVIDERS } from "../topology.ts";

export { CompositeDO, default as CompositeEntry } from "../composite-worker.ts";
export { DeviceDO, default as DeviceEntry } from "../device-worker.ts";
export { default as MockFacilitator, MockFacilitatorDO } from "../mock-facilitator-worker.ts";
export { default as ProviderEntry, ProviderDO, ProviderInternal } from "../provider-worker.ts";
export { default as Router } from "../router-worker.ts";

installFetchGuard();

export interface StagingEnv {
  ROUTER: Fetcher;
  FACILITATOR: Stub<MockFacilitator>;
  ASSETS: Fetcher;
  PAYG_DEPLOY_ENV: string;
  PAYG_PAYMENT_MODE: string;
  /** https://payg.egpivo.dev (Host check). */
  PUBLIC_ORIGIN: string;
  /** Comma-separated individual e-mail addresses (the Access policy's allow-list, repeated here). */
  ACCESS_ALLOWED_EMAILS: string;
  INTROSPECT_MASTER: string;
  COMPOSITE_SEAL_SECRET: string;
  [k: string]: unknown;
}

const MODE = "MOCK";
const ORIGIN_RE = /^https:\/\/[a-z0-9.-]+$/;
const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
const JWT_RE = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/**
 * Settings that belong to the remote MCP / OAuth (CF-4/CF-5 sign-in) or to signing. Their presence
 * means someone is trying to turn on what this deployment leaves out: refuse.
 */
const NOT_IN_STAGING = [
  "MCP_ORIGIN",
  "IDP_AUTHORIZE_URL",
  "IDP_ISSUER",
  "OAUTH_KV",
  "RENTER_DO",
  "MCP_SESSION",
  "MCP",
  "IDP",
  "RENTER_SEAL_SECRET",
  "DASHBOARD_SESSION_SECRET",
  "DASHBOARD_ORIGIN",
];
const SIGNER_KEY_RE = /MNEMONIC|SEED|PRIVATE_KEY|SIGNER|KMD|WALLET|PASSPHRASE|KEYSTORE|ALGOD_TOKEN/i;

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
};
const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "/index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "/index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "/app.js", type: "text/javascript; charset=utf-8" },
  "/present.js": { file: "/present.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { file: "/app.css", type: "text/css; charset=utf-8" },
};

class StagingConfigError extends Error {
  constructor(
    readonly code: "STAGING_CONFIG_INVALID" | "LIVE_MODE_NOT_AUTHORIZED" | "REMOTE_MCP_NOT_AUTHORIZED" | "SIGNER_NOT_ALLOWED",
    message: string,
  ) {
    super(message);
  }
}

function respond(status: number, type: string, body: string | ArrayBuffer | null, extra: Record<string, string> = {}) {
  return new Response(body, { status, headers: { ...SECURITY_HEADERS, ...(body === null ? {} : { "Content-Type": type }), ...extra } });
}
const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  respond(status, "application/json; charset=utf-8", JSON.stringify(body), extra);
const fail = (status: number, code: string, message: string, extra: Record<string, string> = {}) =>
  json(status, { ok: false, mode: MODE, code, message }, extra);

/** Fail closed on anything but the reviewed MOCK staging configuration. Never echoes a value. */
export function assertStagingEnv(env: StagingEnv): { origin: string; allowed: string[] } {
  assertMockOnlyEnv(env);
  assertHostedMcpMockOnly(env);
  if (env.PAYG_DEPLOY_ENV !== "staging") throw new StagingConfigError("STAGING_CONFIG_INVALID", "PAYG_DEPLOY_ENV must be staging");
  if (env.PAYG_PAYMENT_MODE !== "mock") throw new StagingConfigError("LIVE_MODE_NOT_AUTHORIZED", "PAYG_PAYMENT_MODE must be mock");
  for (const k of NOT_IN_STAGING)
    if (env[k] !== undefined) throw new StagingConfigError("REMOTE_MCP_NOT_AUTHORIZED", `${k} is not part of the staging deployment`);
  for (const k of Object.keys(env))
    if (SIGNER_KEY_RE.test(k)) throw new StagingConfigError("SIGNER_NOT_ALLOWED", `${k} is not allowed: staging is MOCK only`);
  requireMaster(env.INTROSPECT_MASTER, "INTROSPECT_MASTER");
  requireMaster(env.COMPOSITE_SEAL_SECRET, "COMPOSITE_SEAL_SECRET");
  const origin = String(env.PUBLIC_ORIGIN ?? "");
  if (!ORIGIN_RE.test(origin)) throw new StagingConfigError("STAGING_CONFIG_INVALID", "PUBLIC_ORIGIN must be an https origin");
  const allowed = String(env.ACCESS_ALLOWED_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0 || !allowed.every((e) => EMAIL_RE.test(e)))
    throw new StagingConfigError("STAGING_CONFIG_INVALID", "ACCESS_ALLOWED_EMAILS must list individual e-mail addresses");
  return { origin, allowed };
}

function b64urlJson(segment: string): Record<string, unknown> | null {
  try {
    const b64 = segment
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(segment.length / 4) * 4, "=");
    const v = JSON.parse(atob(b64));
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The Access headers, checked for presence, shape and consistency (not authenticity: see the header
 * comment). Returns true for an allow-listed, unexpired Access identity.
 */
export function accessAllowed(req: Request, allowed: string[], nowSec: number): boolean {
  const jwt = req.headers.get("cf-access-jwt-assertion") ?? "";
  const email = (req.headers.get("cf-access-authenticated-user-email") ?? "").trim().toLowerCase();
  const m = JWT_RE.exec(jwt);
  if (!m || !email || !allowed.includes(email)) return false;
  const claims = b64urlJson(m[1]);
  if (!claims || typeof claims.email !== "string" || claims.email.toLowerCase() !== email) return false;
  if (typeof claims.exp !== "number" || claims.exp <= nowSec) return false;
  return true;
}

/** The dashboard's GET API routes (same paths as the Node dashboard). */
function isApiRoute(path: string): boolean {
  if (path === "/api/rentals" || path === "/api/policy") return true;
  const m = /^\/api\/rentals\/([^/]+)\/(composition|payments)$/.exec(path);
  if (!m) return false;
  try {
    return ID.test(decodeURIComponent(m[1]));
  } catch {
    return false;
  }
}

/** Fixed, non-secret probe tenant of /healthz (never an Access principal's tenant). */
const probeTenant = () => tenantOf("https://payg.egpivo.dev/healthz", "payg-staging-health");

async function health(env: StagingEnv): Promise<Response> {
  const tenant = probeTenant();
  const confined = tenantConfinedFetch(tenant, (input, init) => env.ROUTER.fetch(input as any, init));
  const ids = [...PROVIDERS.keys(), ...COMPOSITES.keys()];
  const instances: Record<string, { status: number; resources?: number }> = {};
  await Promise.all(
    ids.map(async (id) => {
      try {
        const res = await confined(`${canonicalUrl(tenant, "p", id)}/resources`);
        const body = res.ok ? ((await res.json()) as unknown) : null;
        instances[id] = { status: res.status, ...(Array.isArray(body) ? { resources: body.length } : {}) };
      } catch {
        instances[id] = { status: 0 };
      }
    }),
  );
  let facilitator = false;
  try {
    facilitator = Boolean(await (env.FACILITATOR as any).supported(tenant));
  } catch {
    facilitator = false;
  }
  const ok = facilitator && ids.every((id) => instances[id].status === 200 && (instances[id].resources ?? 0) > 0);
  return json(ok ? 200 : 503, { ok, mode: MODE, env: "staging", checks: { facilitator, instances } });
}

async function handle(req: Request, env: StagingEnv): Promise<Response> {
  let cfg: { origin: string; allowed: string[] };
  try {
    cfg = assertStagingEnv(env);
  } catch (e) {
    return refusalResponse(e);
  }
  const url = new URL(req.url);
  if (url.origin !== cfg.origin) return fail(403, "FORBIDDEN_HOST", "unexpected Host header");
  if (!accessAllowed(req, cfg.allowed, Math.floor(Date.now() / 1000)))
    return fail(403, "ACCESS_REQUIRED", "sign in through Cloudflare Access with an allowed identity");
  if (req.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "read-only staging: GET only", { Allow: "GET" });
  const reqOrigin = req.headers.get("origin");
  if (reqOrigin !== null && reqOrigin !== cfg.origin) return fail(403, "FORBIDDEN_ORIGIN", "cross-origin requests are not allowed");

  const path = url.pathname;
  const st = STATIC[path];
  if (st) {
    const res = await env.ASSETS.fetch(new Request(`${cfg.origin}${st.file}`));
    if (!res.ok) return fail(500, "INTERNAL", "dashboard assets missing");
    return respond(200, st.type, await res.arrayBuffer());
  }
  if (path === "/healthz") return health(env);
  if (isApiRoute(path))
    return json(200, {
      ok: false,
      mode: MODE,
      code: "RENTER_NOT_FOUND",
      message: "no renter in staging: the remote MCP is not deployed, so no rental can exist here",
      retryable: false,
    });
  return fail(404, "NOT_FOUND", "no such route");
}

export default {
  async fetch(req: Request, env: StagingEnv): Promise<Response> {
    const started = Date.now();
    const res = await handle(req, env);
    // Method and status only: no path, no query, no identity, no header value.
    console.log(JSON.stringify({ level: "info", event: "staging.http", method: req.method, status: res.status, ms: Date.now() - started }));
    return res;
  },
};
