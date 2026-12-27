// payg-dashboard (Task 015 CF-5, design §2.1, §2.2 last row, §3.2 "Dashboard session", §4.2
// `dashboard/server.ts` row; D-10(a)). The Workers port of the local read-only dashboard
// (apps/rental-mcp/src/dashboard/server.ts): the same static files (Workers Static Assets, served only
// through this Worker: run_worker_first), the same GET-only `/api` routes, envelopes and security
// headers, plus a first-party session. LOCAL MINIFLARE ONLY in CF-5: no route, no account, no deploy.
//
// - Sign-in (D-10(a)): GET /login starts authorization code + PKCE (S256) against the SAME
//   authorization server as the MCP (payg-mcp, workers-oauth-provider), as its first-party client,
//   scope `dashboard:read`. GET /callback checks the signed login cookie (state + verifier), and
//   payg-mcp redeems the code over the MCP binding (DashboardApi.completeLogin: no URL fetch, the
//   token never reaches this script) and returns only the tenant. The session is a signed, HttpOnly,
//   Secure, SameSite=Strict `__Host-` cookie holding the tenant and the selected profile (HMAC key
//   derived from the DASHBOARD_SESSION_SECRET Worker secret, dashboard/session.ts).
// - Profiles: the session defaults to `demo` when it exists; when the principal has both renter
//   identities, the page shows a profile switcher (GET /profile?p=...). Every view and every API
//   answer is the selected renter identity's only.
// - Security, as the Node dashboard: GET only (HEAD and everything else 405, Allow: GET); the Host must
//   be the configured hostname (DASHBOARD_ORIGIN) and a cross-origin Origin is refused (403); no CORS
//   header ever; strict CSP (self only), no-store, nosniff, no referrer, no framing; static files from
//   a fixed allow-list (no path is derived from the URL); the API is read only (DashboardApi.read ->
//   RenterDO.dashboardRead, the same RentalReader as the MCP read tools, redacted there).
// - MOCK only: live/TestNet/settlement-URL settings or a missing/short session secret refuse every
//   request (503 with the code). The fetch guard refuses every URL fetch at module load; the only
//   outbound paths are the MCP and ASSETS bindings.
import type { Fetcher, Stub } from "cloudflare:workers";
import { egressProbe } from "../egress-probe.ts";
import { assertMockOnlyEnv, installFetchGuard, refusalResponse } from "../fetch-guard.ts";
import type { DashboardApiRpc } from "../mcp/dashboard-api.ts";
import { assertHostedMcpMockOnly, SCOPE_DASHBOARD } from "../mcp/renter-identity.ts";
import {
  clearCookie,
  cookieValue,
  LOGIN_COOKIE,
  LOGIN_TTL_SEC,
  newLogin,
  openLogin,
  openSession,
  requireSessionSecret,
  SESSION_COOKIE,
  SESSION_TTL_SEC,
  type Session,
  sameString,
  sealLogin,
  sealSession,
  setCookie,
} from "./session.ts";

installFetchGuard();

export interface DashboardEnv {
  /** payg-mcp's DashboardApi entrypoint (RPC; sign-in exchange and read-only renter reads). */
  MCP: Stub<DashboardApiRpc>;
  /** Workers Static Assets: the unchanged files of apps/rental-mcp/src/dashboard/public. */
  ASSETS: Fetcher;
  /** Public https origin of this dashboard (Host check, redirect URI); e.g. https://dashboard.payg.test locally. */
  DASHBOARD_ORIGIN: string;
  /** Public https origin of the authorization server (payg-mcp), where the browser signs in. */
  MCP_ORIGIN: string;
  /** Worker secret: the HKDF input of the cookie MAC keys. */
  DASHBOARD_SESSION_SECRET: string;
  [k: string]: unknown;
}

const MODE = "MOCK";
const ORIGIN_RE = /^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const CATEGORIES = ["active", "pending", "ended", "refund", "refused", "unknown"];
const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
};
/** The static allow-list (same files as the Node dashboard); the HTML needs a session. */
const STATIC: Record<string, { file: string; type: string; html?: true }> = {
  "/": { file: "/index.html", type: "text/html; charset=utf-8", html: true },
  "/index.html": { file: "/index.html", type: "text/html; charset=utf-8", html: true },
  "/app.js": { file: "/app.js", type: "text/javascript; charset=utf-8" },
  "/present.js": { file: "/present.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { file: "/app.css", type: "text/css; charset=utf-8" },
};

const nowSec = () => Math.floor(Date.now() / 1000);

function respond(
  status: number,
  type: string,
  body: string | ArrayBuffer | null,
  extra: Record<string, string> = {},
  cookies: string[] = [],
) {
  const headers = new Headers({ ...SECURITY_HEADERS, ...(body === null ? {} : { "Content-Type": type }), ...extra });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(body, { status, headers });
}
const json = (status: number, body: unknown, extra: Record<string, string> = {}, cookies: string[] = []) =>
  respond(status, "application/json; charset=utf-8", JSON.stringify(body), extra, cookies);
const fail = (status: number, code: string, message: string, extra: Record<string, string> = {}) =>
  json(status, { ok: false, mode: MODE, code, message }, extra);
const redirect = (to: string, cookies: string[] = []) => respond(302, "", null, { Location: to }, cookies);
const htmlEscape = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The selected profile's renter identity, from the session cookie only. */
function session(req: Request, env: DashboardEnv): Session | null {
  return openSession(env.DASHBOARD_SESSION_SECRET, cookieValue(req.headers.get("cookie"), SESSION_COOKIE), nowSec());
}

async function login(env: DashboardEnv, origin: string): Promise<Response> {
  const redirectUri = `${origin}/callback`;
  const c = await env.MCP.client(redirectUri);
  if ("error" in c) return fail(503, "SIGN_IN_UNAVAILABLE", "the sign-in service is unavailable");
  const l = newLogin(nowSec());
  const to = new URL(`${env.MCP_ORIGIN}/authorize`);
  to.searchParams.set("response_type", "code");
  to.searchParams.set("client_id", c.clientId);
  to.searchParams.set("redirect_uri", redirectUri);
  to.searchParams.set("scope", SCOPE_DASHBOARD);
  to.searchParams.set("state", l.state);
  to.searchParams.set("code_challenge", l.challenge);
  to.searchParams.set("code_challenge_method", "S256");
  return redirect(to.toString(), [setCookie(LOGIN_COOKIE, sealLogin(env.DASHBOARD_SESSION_SECRET, l), LOGIN_TTL_SEC, "Lax")]);
}

async function callback(req: Request, env: DashboardEnv, origin: string, url: URL): Promise<Response> {
  const clearLogin = clearCookie(LOGIN_COOKIE, "Lax");
  const l = openLogin(env.DASHBOARD_SESSION_SECRET, cookieValue(req.headers.get("cookie"), LOGIN_COOKIE), nowSec());
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code");
  const denied = (message: string) =>
    respond(
      403,
      "text/html; charset=utf-8",
      `<!doctype html><meta charset="utf-8"><title>PAYG dashboard</title><p>${htmlEscape(message)}</p><p><a href="/login">Sign in again</a></p>`,
      {},
      [clearLogin],
    );
  if (!l || !state || !sameString(l.state, state)) return denied("Sign-in failed: the sign-in request expired or did not start here.");
  if (url.searchParams.get("error") || !code) return denied("Sign-in was not completed.");
  const c = await env.MCP.client(`${origin}/callback`);
  if ("error" in c) return fail(503, "SIGN_IN_UNAVAILABLE", "the sign-in service is unavailable");
  const r = await env.MCP.completeLogin({ code, verifier: l.verifier, redirectUri: `${origin}/callback`, clientId: c.clientId });
  if ("error" in r) return denied("Sign-in failed.");
  const profiles = await env.MCP.profiles(r.tenant);
  const profile = profiles.includes("demo") || profiles.length === 0 ? "demo" : profiles[0];
  const cookie = sealSession(env.DASHBOARD_SESSION_SECRET, { tenant: r.tenant, profile, exp: nowSec() + SESSION_TTL_SEC });
  // 200 + same-origin refresh instead of a 302: the request that arrives here is the end of a
  // cross-site redirect chain, on which a browser does not send a SameSite=Strict cookie. The refresh
  // is a new same-site navigation, so the session cookie set here is sent with it.
  return respond(
    200,
    "text/html; charset=utf-8",
    '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/"><title>PAYG dashboard</title><p><a href="/">Continue to the dashboard</a></p>',
    {},
    [setCookie(SESSION_COOKIE, cookie, SESSION_TTL_SEC, "Strict"), clearLogin],
  );
}

/** The unchanged index.html, plus a profile switcher when the principal has both renter identities. */
async function index(env: DashboardEnv, origin: string, s: Session): Promise<Response> {
  const res = await env.ASSETS.fetch(new Request(`${origin}/index.html`));
  if (!res.ok) return fail(500, "INTERNAL", "dashboard assets missing");
  let html = await res.text();
  const profiles = await env.MCP.profiles(s.tenant);
  if (profiles.length > 1) {
    const links = profiles
      .map((p) => `<a href="/profile?p=${p}" data-profile="${p}"${p === s.profile ? ' aria-current="page"' : ""}>${p}</a>`)
      .join(" ");
    html = html.replace(
      '<span class="spacer"></span>',
      `<nav class="tabs" data-testid="profile-switcher" aria-label="Profile">Profile: ${links}</nav><span class="spacer"></span>`,
    );
  }
  return respond(200, "text/html; charset=utf-8", html);
}

/** `/api/...` -> one validated read route (same rules as the Node dashboard), or an error response. */
function apiRoute(url: URL): { route: Parameters<DashboardApiRpc["read"]>[2] } | { error: Response } | null {
  const path = url.pathname;
  if (path === "/api/rentals") {
    const category = url.searchParams.get("category") ?? undefined;
    const cursor = url.searchParams.get("cursor") ?? undefined;
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw === null ? undefined : Number(limitRaw);
    if (
      (category !== undefined && !CATEGORIES.includes(category)) ||
      (cursor !== undefined && !ID.test(cursor)) ||
      (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50))
    )
      return { error: fail(400, "BAD_REQUEST", "invalid query") };
    return { route: { kind: "rentals", category, cursor, limit } };
  }
  if (path === "/api/policy") return { route: { kind: "policy" } };
  const m = /^\/api\/rentals\/([^/]+)\/(composition|payments)$/.exec(path);
  if (!m) return null;
  let id: string | null;
  try {
    id = decodeURIComponent(m[1]);
  } catch (e) {
    if (!(e instanceof URIError)) throw e;
    id = null; // malformed percent-encoding -> 400, never a crash
  }
  if (id === null || !ID.test(id)) return { error: fail(400, "BAD_REQUEST", "invalid rentalId") };
  return { route: { kind: m[2] as "composition" | "payments", rentalId: id } };
}

function log(event: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ level: "info", event, ...fields }));
}

async function handle(req: Request, env: DashboardEnv): Promise<Response> {
  const probe = await egressProbe(req);
  if (probe) return probe;
  let origin: string;
  try {
    assertMockOnlyEnv(env);
    assertHostedMcpMockOnly(env);
    requireSessionSecret(env.DASHBOARD_SESSION_SECRET);
    origin = String(env.DASHBOARD_ORIGIN ?? "");
    if (!ORIGIN_RE.test(origin) || !ORIGIN_RE.test(String(env.MCP_ORIGIN ?? "")))
      throw Object.assign(new Error("DASHBOARD_ORIGIN and MCP_ORIGIN must be https origins"), { code: "CONFIG_INVALID" });
  } catch (e) {
    return refusalResponse(e);
  }
  if (req.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "read-only dashboard: GET only", { Allow: "GET" });
  const url = new URL(req.url);
  // The configured hostname only (DNS-rebinding / Host-confusion guard), as the Node dashboard's loopback authority check.
  if (url.origin !== origin) return fail(403, "FORBIDDEN_HOST", "unexpected Host header");
  const reqOrigin = req.headers.get("origin");
  if (reqOrigin !== null && reqOrigin !== origin) return fail(403, "FORBIDDEN_ORIGIN", "cross-origin requests are not allowed");

  const path = url.pathname;
  if (path === "/login") return login(env, origin);
  if (path === "/callback") return callback(req, env, origin, url);

  const st = STATIC[path];
  if (st && !st.html) {
    const res = await env.ASSETS.fetch(new Request(`${origin}${st.file}`));
    if (!res.ok) return fail(500, "INTERNAL", "dashboard assets missing");
    return respond(200, st.type, await res.arrayBuffer());
  }
  const s = session(req, env);
  if (st?.html) return s ? index(env, origin, s) : redirect("/login");
  if (path === "/profile") {
    if (!s) return redirect("/login");
    const p = url.searchParams.get("p");
    if (p !== "demo" && p !== "readonly") return fail(400, "BAD_REQUEST", "invalid profile");
    if (!(await env.MCP.profiles(s.tenant)).includes(p)) return fail(404, "NOT_FOUND", "no such profile for this sign-in");
    // Same expiry: switching the profile never extends the session.
    return redirect("/", [
      setCookie(SESSION_COOKIE, sealSession(env.DASHBOARD_SESSION_SECRET, { ...s, profile: p }), Math.max(0, s.exp - nowSec()), "Strict"),
    ]);
  }
  if (path === "/api" || path.startsWith("/api/")) {
    const r = apiRoute(url);
    if (!r) return fail(404, "NOT_FOUND", "no such route");
    if ("error" in r) return r.error;
    if (!s) return fail(401, "UNAUTHENTICATED", "sign in at /login");
    const out = await env.MCP.read(s.tenant, s.profile, r.route);
    return respond(out.status, "application/json; charset=utf-8", out.body);
  }
  return fail(404, "NOT_FOUND", "no such route");
}

export default {
  async fetch(req: Request, env: DashboardEnv): Promise<Response> {
    const started = Date.now();
    const res = await handle(req, env);
    log("dashboard.http", { method: req.method, status: res.status, ms: Date.now() - started });
    return res;
  },
};
