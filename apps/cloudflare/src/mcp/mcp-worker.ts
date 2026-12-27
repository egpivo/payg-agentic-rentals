// payg-mcp (Task 015 CF-4, design §2.1, §3; D-2 with conditions, D-6(a), D-7(a), D-13(a); ADR-CF4
// draft). The remote MCP: OAuth 2.1 authorization server + the `/mcp` resource, the McpSessionDO
// (transport only) and the RenterDO (tool layer and payment runtime). LOCAL MINIFLARE ONLY in CF-4:
// no route, no account, no deploy.
//
// - Authorization server: @cloudflare/workers-oauth-provider (authorization code + PKCE, Dynamic
//   Client Registration, RFC 8414 / RFC 9728 metadata, hashed tokens in OAUTH_KV).
// - Sign-in: GET /authorize shows a consent page where the user picks the profile (`demo` =
//   rentals:read + rentals:reserve, `readonly` = rentals:read). The approved request goes to the
//   upstream IdP (locally the stub IdP Worker; its code is exchanged over the IDP RPC binding, never
//   a URL fetch). At /callback the tenant is computed from the IdP's validated `iss`/`sub` only
//   (design §2.4 item 1) and recorded with the profile in the grant's props.
// - /mcp (bearer token): the tenant and profile come from the grant, the capability from the token's
//   CURRENT scopes, per call. Each request goes to its McpSessionDO with internal headers that this
//   Worker sets (client-supplied x-payg-* headers are dropped).
// - POST /mcp/reset (bearer token): D-13(a) `reset` of the caller's own renter identity.
// - MOCK only (D-2 condition 1): any live/TestNet/settlement-URL setting or a missing
//   RENTER_SEAL_SECRET refuses every request before the OAuth layer (503 with the code). The fetch
//   guard refuses every URL fetch at module load.
import OAuthProvider, {
  AuthorizationError,
  authorizationErrorRedirect,
  insufficientScope,
  type OAuthProviderOptions,
} from "@cloudflare/workers-oauth-provider";
import { egressProbe } from "../egress-probe.ts";
import { assertMockOnlyEnv, installFetchGuard, refusalResponse } from "../fetch-guard.ts";
import { isTenant, tenantOf } from "../identity.ts";
import { isDashboardClient } from "./dashboard-api.ts";
import type { McpEnv } from "./env.ts";
import {
  assertHostedMcpMockOnly,
  capabilityFor,
  grantScopes,
  isProfile,
  type Profile,
  profileFor,
  renterName,
  requireRenterSealSecret,
  SCOPE_DASHBOARD,
  SCOPE_READ,
  SCOPE_RESERVE,
  SCOPES_SUPPORTED,
} from "./renter-identity.ts";
import { H_CAPABILITY, H_RENTER, H_SESSION } from "./session-do.ts";

export { DashboardApi } from "./dashboard-api.ts";
export { RenterDO } from "./renter-do.ts";
export { McpSessionDO } from "./session-do.ts";

installFetchGuard();

const SESSION_ID_RE = /^[0-9a-f]{64}$/;

const htmlEscape = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const jsonError = (status: number, error: string, message: string) => Response.json({ error, message }, { status });

interface GrantProps {
  tenant: string;
  profile: Profile;
}

interface ApiCtx {
  props?: unknown;
  auth?: { scope?: string[]; token?: string; audience?: string };
}

/** The validated grant of this request, or null. */
function grantOf(ctx: ApiCtx): GrantProps | null {
  const p = ctx.props as Partial<GrantProps> | undefined;
  return p && isTenant(p.tenant) && isProfile(p.profile) ? { tenant: p.tenant, profile: p.profile } : null;
}

async function api(req: Request, env: McpEnv, ctx: ApiCtx): Promise<Response> {
  const grant = grantOf(ctx);
  if (!grant) return jsonError(403, "FORBIDDEN", "grant has no renter identity");
  const scopes = ctx.auth?.scope ?? [];
  const capability = capabilityFor(grant.profile, scopes);
  if (!capability) return insufficientScope(ctx.auth as any, [SCOPE_READ]);
  const renter = renterName(grant.tenant, grant.profile);
  const path = new URL(req.url).pathname;

  if (path === "/mcp/reset") {
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    // Resetting a demo renter destroys its MOCK key and rentals: it needs the profile's full grant.
    if (grant.profile === "demo" && capability !== "reserve") return insufficientScope(ctx.auth as any, [SCOPE_READ, SCOPE_RESERVE]);
    const r = await env.RENTER_DO.get(env.RENTER_DO.idFromName(renter)).reset(renter);
    return Response.json(r, { status: r.reset ? 200 : 409 });
  }
  if (path !== "/mcp") return jsonError(404, "NOT_FOUND", "not found");
  if (req.method === "GET") return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });
  if (req.method !== "POST" && req.method !== "DELETE") return new Response(null, { status: 405, headers: { Allow: "POST, DELETE" } });

  let sessionId = req.headers.get("mcp-session-id");
  const body = req.method === "POST" ? await req.text() : null;
  if (!sessionId) {
    let initializing = false;
    try {
      const m = JSON.parse(body ?? "null");
      initializing = !Array.isArray(m) && m?.method === "initialize";
    } catch {
      initializing = false;
    }
    if (!initializing)
      return Response.json(
        { jsonrpc: "2.0", error: { code: -32000, message: "Mcp-Session-Id header is required" }, id: null },
        { status: 400 },
      );
    sessionId = env.MCP_SESSION.newUniqueId().toString();
  }
  if (!SESSION_ID_RE.test(sessionId))
    return Response.json({ jsonrpc: "2.0", error: { code: -32001, message: "session not found" }, id: null }, { status: 404 });
  const headers = new Headers();
  for (const k of ["accept", "content-type", "mcp-protocol-version", "last-event-id"]) {
    const v = req.headers.get(k);
    if (v !== null) headers.set(k, v);
  }
  headers.set(H_RENTER, renter);
  headers.set(H_CAPABILITY, capability);
  headers.set(H_SESSION, sessionId);
  let id: ReturnType<McpEnv["MCP_SESSION"]["idFromString"]>;
  try {
    id = env.MCP_SESSION.idFromString(sessionId); // ids are namespace-checked: a forged id does not parse
  } catch {
    return Response.json({ jsonrpc: "2.0", error: { code: -32001, message: "session not found" }, id: null }, { status: 404 });
  }
  const stub = env.MCP_SESSION.get(id);
  return stub.fetch(new Request("https://payg-mcp.internal/session", { method: req.method, headers, body }));
}

function consentPage(clientName: string, redirectHost: string, loopback: boolean, handle: string): string {
  return `<!doctype html>
<meta charset="utf-8">
<title>PAYG sandbox: authorize ${htmlEscape(clientName)}</title>
<h1>Allow ${htmlEscape(clientName)} to use your PAYG MOCK sandbox?</h1>
<p>This app registered itself; its name is not verified. Access will be sent to <strong>${htmlEscape(redirectHost)}</strong>.</p>
${loopback ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>" : ""}
<p>All payments are MOCK (simulated). No real or TestNet funds are ever used.</p>
<form method="post">
  <input type="hidden" name="handle" value="${htmlEscape(handle)}">
  <label><input type="radio" name="profile" value="demo" checked> demo: browse, reserve, pay (MOCK), operate and release (${SCOPE_READ} ${SCOPE_RESERVE})</label><br>
  <label><input type="radio" name="profile" value="readonly"> readonly: browse and view only (${SCOPE_READ})</label>
  <p><button name="decision" value="approve">Allow</button> <button name="decision" value="deny">Deny</button></p>
</form>`;
}

/** CF-5 (D-10(a)): the consent page of the first-party dashboard client: read-only, no profile choice. */
function dashboardConsentPage(redirectHost: string, handle: string): string {
  return `<!doctype html>
<meta charset="utf-8">
<title>PAYG sandbox: sign in to the dashboard</title>
<h1>Sign in to the PAYG dashboard?</h1>
<p>The read-only PAYG dashboard at <strong>${htmlEscape(redirectHost)}</strong> will show your MOCK rentals (${SCOPE_DASHBOARD}). It cannot reserve, pay, operate or release anything.</p>
<form method="post">
  <input type="hidden" name="handle" value="${htmlEscape(handle)}">
  <input type="hidden" name="profile" value="dashboard">
  <p><button name="decision" value="approve">Allow</button> <button name="decision" value="deny">Deny</button></p>
</form>`;
}

async function site(req: Request, env: McpEnv): Promise<Response> {
  const url = new URL(req.url);
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (url.pathname === "/authorize" && req.method === "GET") {
      const request = await oauth.parseAuthRequest(req);
      const details = await oauth.describeConsent(request);
      const consent = await oauth.beginConsent(request);
      consent.headers.set("Content-Type", "text/html; charset=utf-8");
      const page = (await isDashboardClient(env, request.clientId))
        ? dashboardConsentPage(details.redirectHost, consent.handle)
        : consentPage(details.clientName, details.redirectHost, details.redirectIsLoopback, consent.handle);
      return new Response(page, { headers: consent.headers });
    }
    if (url.pathname === "/authorize" && req.method === "POST") {
      const form = await req.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(req, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      // CF-5: the dashboard's consent form posts profile=dashboard; dashboard:read is approved only for
      // the dashboard client, and the dashboard client never gets a rental scope (re-checked at /callback).
      const forDashboard = form.get("profile") === "dashboard";
      const profile = form.get("profile") === "readonly" ? "readonly" : "demo";
      const scope = forDashboard ? [SCOPE_DASHBOARD] : grantScopes(profile === "demo" ? [SCOPE_READ, SCOPE_RESERVE] : [SCOPE_READ]);
      const approved = await oauth.approveConsent(req, handle, { scope });
      if (forDashboard !== (await isDashboardClient(env, approved.request.clientId)))
        return new Response("authorization failed: invalid_request", {
          status: 400,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      const { state, headers } = await oauth.beginUpstream(approved.request, { headers: approved.headers });
      const to = new URL(env.IDP_AUTHORIZE_URL);
      to.searchParams.set("client_id", "payg-mcp");
      to.searchParams.set("redirect_uri", `${url.origin}/callback`);
      to.searchParams.set("state", state);
      headers.set("Location", to.toString());
      return new Response(null, { status: 302, headers });
    }
    if (url.pathname === "/callback" && req.method === "GET") {
      const { request: original, headers } = await oauth.finishUpstream(req);
      const code = url.searchParams.get("code");
      if (url.searchParams.get("error") || !code) {
        headers.set("Location", authorizationErrorRedirect(original, "access_denied"));
        return new Response(null, { status: 302, headers });
      }
      const who = await env.IDP.exchange(code, `${url.origin}/callback`);
      if ("error" in who || who.iss !== env.IDP_ISSUER || !who.sub) {
        headers.set("Location", authorizationErrorRedirect(original, "access_denied", "sign-in failed"));
        return new Response(null, { status: 302, headers });
      }
      // The authoritative scope decision (CF-5): the dashboard client gets dashboard:read and nothing
      // else; every other client gets rental scopes only (grantScopes never yields dashboard:read).
      const dashboard = await isDashboardClient(env, original.clientId);
      const scope = dashboard ? (original.scope.includes(SCOPE_DASHBOARD) ? [SCOPE_DASHBOARD] : []) : grantScopes(original.scope);
      if (scope.length === 0) {
        headers.set("Location", authorizationErrorRedirect(original, "invalid_scope"));
        return new Response(null, { status: 302, headers });
      }
      // A dashboard grant carries no rental scope, so its "readonly" profile never opens /mcp
      // (capabilityFor() is null and requiredScopes refuses it).
      const profile = profileFor(scope);
      const tenant = tenantOf(who.iss, who.sub);
      const props: GrantProps = { tenant, profile };
      const { redirectTo } = await oauth.completeAuthorization({
        request: original,
        userId: tenant,
        metadata: { profile: dashboard ? "dashboard" : profile },
        scope,
        props,
      });
      headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers });
    }
  } catch (e) {
    if (e instanceof AuthorizationError) {
      if (e.redirectUri)
        return new Response(null, { status: 302, headers: { Location: authorizationErrorRedirect(e as any, e.code, e.description) } });
      return new Response(`authorization failed: ${htmlEscape(e.code)}`, {
        status: 400,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    throw e;
  }
  return new Response("not found", { status: 404 });
}

/** One provider per public origin (MCP_ORIGIN var; e.g. https://mcp.payg.test locally). Config only, no randomness. */
const providers = new Map<string, OAuthProvider<McpEnv>>();
const ORIGIN_RE = /^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/;

/** The authorization server's options for one public origin (shared with DashboardApi, CF-5). */
export function oauthOptions(origin: string): OAuthProviderOptions<McpEnv> {
  return {
    resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: "PAYG rental MCP (MOCK sandbox)" },
    apiRoute: ["/mcp"],
    apiHandler: { fetch: (req: Request, env: McpEnv, ctx: any) => api(req, env, ctx) } as any,
    defaultHandler: { fetch: (req: Request, env: McpEnv) => site(req, env) } as any,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    // dashboard:read is supported (CF-5) but not advertised: see hideDashboardScope().
    scopesSupported: [...SCOPES_SUPPORTED, SCOPE_DASHBOARD],
    requiredScopes: [SCOPE_READ],
    accessTokenTTL: 3600,
  };
}

export function providerFor(origin: string): OAuthProvider<McpEnv> {
  const cached = providers.get(origin);
  if (cached) return cached;
  const p = new OAuthProvider<McpEnv>(oauthOptions(origin));
  providers.set(origin, p);
  return p;
}

/**
 * CF-5: the first-party dashboard scope is not offered to registered MCP clients, so the metadata
 * documents leave it out (RFC 8414 §2: a server MAY omit supported scope values). Grants enforce it
 * independently (site() /callback).
 */
async function hideDashboardScope(res: Response): Promise<Response> {
  if (!res.ok || !(res.headers.get("content-type") ?? "").includes("application/json")) return res;
  const doc = (await res.json()) as Record<string, unknown>;
  if (Array.isArray(doc.scopes_supported)) doc.scopes_supported = doc.scopes_supported.filter((x) => x !== SCOPE_DASHBOARD);
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(doc), { status: res.status, headers });
}

export default {
  async fetch(req: Request, env: McpEnv, ctx: unknown): Promise<Response> {
    const probe = await egressProbe(req);
    if (probe) return probe;
    let origin: string;
    try {
      assertMockOnlyEnv(env);
      assertHostedMcpMockOnly(env);
      requireRenterSealSecret(env.RENTER_SEAL_SECRET);
      origin = String(env.MCP_ORIGIN ?? "");
      if (!ORIGIN_RE.test(origin)) throw Object.assign(new Error("MCP_ORIGIN must be an https origin"), { code: "CONFIG_INVALID" });
    } catch (e) {
      return refusalResponse(e);
    }
    const url = new URL(req.url);
    if (url.origin !== origin) return jsonError(404, "NOT_FOUND", "unknown host");
    const res: Response = await (providerFor(origin) as any).fetch(req, env, ctx);
    return url.pathname.startsWith("/.well-known/") ? hideDashboardScope(res) : res;
  },
};
