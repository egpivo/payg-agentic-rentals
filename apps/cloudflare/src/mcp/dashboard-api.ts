// DashboardApi (Task 015 CF-5, design §2.1 bindings table, §3.1 "Dashboard reads", §3.2 "Dashboard
// session", D-10(a)). A WorkerEntrypoint of payg-mcp with NO HTTP route: the only caller is the
// payg-dashboard script through its `MCP` service binding (RPC). It exposes exactly what the dashboard
// needs and nothing that writes rental or payment state:
// - client(redirectUri): the first-party dashboard OAuth client (a public client, authorization code
//   + PKCE, registered once in OAUTH_KV by this script; never through Dynamic Client Registration);
// - completeLogin(...): redeems the dashboard's authorization code with its PKCE verifier at the SAME
//   authorization server's token endpoint (in-process, no URL fetch), checks that the grant is the
//   dashboard client's `dashboard:read` grant, revokes it at once and returns only the tenant (computed
//   at the IdP callback from iss/sub, design §2.4 item 1). The bearer token never leaves payg-mcp;
// - profiles(tenant): which renter identities of the tenant exist (`demo`, `readonly`);
// - read(tenant, profile, route): one GET of the dashboard API, answered by RenterDO.dashboardRead()
//   (the same RentalReader as the MCP read tools; never the coordinator).
// MOCK only: the same refusals as the rest of payg-mcp (D-2 condition 1). No module-scope randomness.
import { WorkerEntrypoint } from "cloudflare:workers";
import { getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { assertMockOnlyEnv } from "../fetch-guard.ts";
import { isTenant } from "../identity.ts";
import type { McpEnv } from "./env.ts";
import { oauthOptions, providerFor } from "./mcp-worker.ts";
import type { DashboardReadRoute } from "./renter-do.ts";
import {
  assertHostedMcpMockOnly,
  isProfile,
  PROFILES,
  type Profile,
  renterName,
  requireRenterSealSecret,
  SCOPE_DASHBOARD,
} from "./renter-identity.ts";

/** OAUTH_KV key of the dashboard client record (the library's own keys are `client:`, `grant:`, `token:`). */
export const DASHBOARD_CLIENT_KEY = "payg:dashboard-client";
const REDIRECT_RE = /^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?\/callback$/;
const RENTAL_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const CATEGORIES = ["active", "pending", "ended", "refund", "refused", "unknown"];

interface Kv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

/** Is `clientId` the first-party dashboard client? (Used by the consent page and the IdP callback.) */
export async function isDashboardClient(env: McpEnv, clientId: string): Promise<boolean> {
  const raw = await (env.OAUTH_KV as Kv).get(DASHBOARD_CLIENT_KEY);
  if (!raw || !clientId) return false;
  try {
    return (JSON.parse(raw) as { clientId?: string }).clientId === clientId;
  } catch {
    return false;
  }
}

/** A dashboard read route as received over RPC: re-validated here (defence in depth). */
export function validRoute(r: unknown): DashboardReadRoute | null {
  const x = r as Record<string, unknown> | null;
  if (!x || typeof x !== "object") return null;
  if (x.kind === "policy") return { kind: "policy" };
  if ((x.kind === "composition" || x.kind === "payments") && typeof x.rentalId === "string" && RENTAL_ID_RE.test(x.rentalId))
    return { kind: x.kind, rentalId: x.rentalId };
  if (x.kind === "rentals") {
    const category = x.category === undefined ? undefined : String(x.category);
    const cursor = x.cursor === undefined ? undefined : String(x.cursor);
    const limit = x.limit === undefined ? undefined : Number(x.limit);
    if (category !== undefined && !CATEGORIES.includes(category)) return null;
    if (cursor !== undefined && !RENTAL_ID_RE.test(cursor)) return null;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) return null;
    return { kind: "rentals", category, cursor, limit };
  }
  return null;
}

export type LoginResult = { tenant: string } | { error: string };

export interface DashboardApiRpc {
  client(redirectUri: string): Promise<{ clientId: string } | { error: string }>;
  completeLogin(o: { code: string; verifier: string; redirectUri: string; clientId: string }): Promise<LoginResult>;
  profiles(tenant: string): Promise<Profile[]>;
  read(tenant: string, profile: Profile, route: DashboardReadRoute): Promise<{ status: number; body: string }>;
}

export class DashboardApi extends WorkerEntrypoint<McpEnv> implements DashboardApiRpc {
  /** The configured issuer origin, after the same MOCK-only checks as the public entry. */
  private origin(): string {
    assertMockOnlyEnv(this.env);
    assertHostedMcpMockOnly(this.env);
    requireRenterSealSecret(this.env.RENTER_SEAL_SECRET);
    const origin = String(this.env.MCP_ORIGIN ?? "");
    if (!/^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/.test(origin)) throw Object.assign(new Error("MCP_ORIGIN"), { code: "CONFIG_INVALID" });
    return origin;
  }

  async client(redirectUri: string): Promise<{ clientId: string } | { error: string }> {
    try {
      this.origin();
    } catch (e) {
      return { error: (e as { code?: string }).code ?? "CONFIG_INVALID" };
    }
    if (typeof redirectUri !== "string" || !REDIRECT_RE.test(redirectUri)) return { error: "invalid_redirect_uri" };
    const kv = this.env.OAUTH_KV as Kv;
    const raw = await kv.get(DASHBOARD_CLIENT_KEY);
    if (raw) {
      const rec = JSON.parse(raw) as { clientId: string; redirectUri: string };
      if (rec.redirectUri === redirectUri) return { clientId: rec.clientId };
    }
    const helpers = getOAuthApi(oauthOptions(this.origin()), this.env);
    const c = await helpers.createClient({
      clientName: "PAYG dashboard (first party, read only)",
      redirectUris: [redirectUri],
      grantTypes: ["authorization_code"] as never,
      responseTypes: ["code"],
      tokenEndpointAuthMethod: "none",
    });
    await kv.put(DASHBOARD_CLIENT_KEY, JSON.stringify({ clientId: c.clientId, redirectUri }));
    return { clientId: c.clientId };
  }

  async completeLogin(o: { code: string; verifier: string; redirectUri: string; clientId: string }): Promise<LoginResult> {
    let origin: string;
    try {
      origin = this.origin();
    } catch (e) {
      return { error: (e as { code?: string }).code ?? "CONFIG_INVALID" };
    }
    if (!(await isDashboardClient(this.env, String(o?.clientId ?? "")))) return { error: "invalid_client" };
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: String(o.code ?? ""),
      redirect_uri: String(o.redirectUri ?? ""),
      client_id: String(o.clientId),
      code_verifier: String(o.verifier ?? ""),
    });
    // The authorization server's own token endpoint, in this isolate (no URL fetch, no binding hop).
    const res: Response = await (providerFor(origin) as any).fetch(
      new Request(`${origin}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      }),
      this.env,
      this.ctx,
    );
    if (!res.ok) return { error: "invalid_grant" };
    const token = (await res.json()) as { access_token?: string };
    if (!token.access_token) return { error: "invalid_grant" };
    const helpers = getOAuthApi(oauthOptions(origin), this.env);
    const t = await helpers.unwrapToken<{ tenant?: string }>(token.access_token);
    if (!t) return { error: "invalid_grant" };
    // The dashboard keeps no bearer token: the grant is revoked as soon as the tenant is known.
    await helpers.revokeGrant(t.grantId, t.userId);
    const tenant = t.grant.props?.tenant;
    if (t.grant.clientId !== o.clientId || !t.grant.scope.includes(SCOPE_DASHBOARD) || !isTenant(tenant)) return { error: "invalid_grant" };
    return { tenant };
  }

  async profiles(tenant: string): Promise<Profile[]> {
    if (!isTenant(tenant)) return [];
    try {
      this.origin();
    } catch {
      return [];
    }
    const out: Profile[] = [];
    for (const p of PROFILES) {
      const renter = renterName(tenant, p);
      if (await this.env.RENTER_DO.get(this.env.RENTER_DO.idFromName(renter)).dashboardExists(renter)) out.push(p);
    }
    return out;
  }

  async read(tenant: string, profile: Profile, route: DashboardReadRoute): Promise<{ status: number; body: string }> {
    const bad = (code: string, message: string, status = 400) => ({
      status,
      body: JSON.stringify({ ok: false, mode: "MOCK", code, message, retryable: false }),
    });
    try {
      this.origin();
    } catch (e) {
      return bad((e as { code?: string }).code ?? "CONFIG_INVALID", "configuration refused", 503);
    }
    if (!isTenant(tenant) || !isProfile(profile)) return bad("BAD_REQUEST", "invalid renter");
    const r = validRoute(route);
    if (!r) return bad("BAD_REQUEST", "invalid query");
    const renter = renterName(tenant, profile);
    return this.env.RENTER_DO.get(this.env.RENTER_DO.idFromName(renter)).dashboardRead(renter, r);
  }
}
