// Local (Miniflare/workerd) layout of the remote MCP (Task 015 CF-4, design §2.1 bindings table). Same
// approach as the role layout (miniflare-options.ts): plain option objects, no Cloudflare account, no
// remote bindings, no route. The local wrangler file `apps/cloudflare/wrangler/mcp/payg-mcp.toml` is
// rendered from the same table (a test keeps them in sync).
//
// | script        | DO classes              | bindings                                                       |
// | payg-mcp      | McpSessionDO, RenterDO  | ROUTER (fetch), IDP (RPC), OAUTH_KV (KV), RENTER_SEAL_SECRET    |
// | payg-stub-idp | none                    | STUB_IDP_SECRET (local stand-in for the upstream IdP; never deployed) |
import { dirname } from "node:path";
import type { BuiltScript } from "../build.ts";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS } from "../miniflare-options.ts";
import { STUB_IDP_ISSUER } from "./stub-idp-constants.ts";

export const MCP_ROLE = {
  durableObjects: { MCP_SESSION: "McpSessionDO", RENTER_DO: "RenterDO" },
  serviceBindings: { ROUTER: "payg-router", IDP: "payg-stub-idp" } as Record<string, string>,
  kvNamespaces: ["OAUTH_KV"],
  secrets: ["RENTER_SEAL_SECRET"],
  vars: ["MCP_ORIGIN", "IDP_AUTHORIZE_URL", "IDP_ISSUER", "RECONCILE_INTERVAL_MS", "IDLE_TTL_MS"],
} as const;

/** Where the user's browser signs in locally (the stub IdP's page; dispatched to payg-stub-idp in tests). */
export const LOCAL_MCP_ORIGIN = "https://mcp.payg.test";
export const LOCAL_IDP_AUTHORIZE_URL = "https://stub-idp.payg.test/authorize";
export { STUB_IDP_ISSUER };

export interface McpLayoutOptions {
  scripts: Record<string, BuiltScript>;
  renterSealSecret?: string;
  stubIdpSecret: string;
  /** Extra env vars for payg-mcp (negative tests: refused live/TestNet settings). */
  mcpEnv?: Record<string, string>;
  alarmVars?: { RECONCILE_INTERVAL_MS?: string; IDLE_TTL_MS?: string };
  outboundService: (req: Request) => Response | Promise<Response>;
}

const base = (s: BuiltScript, outboundService: McpLayoutOptions["outboundService"]) => ({
  name: s.name,
  modules: true,
  scriptPath: s.path,
  modulesRoot: dirname(s.path),
  compatibilityDate: COMPATIBILITY_DATE,
  compatibilityFlags: COMPATIBILITY_FLAGS,
  outboundService,
});

export function mcpWorkers(o: McpLayoutOptions): Record<string, unknown>[] {
  const bindings: Record<string, string> = {
    MCP_ORIGIN: LOCAL_MCP_ORIGIN,
    IDP_AUTHORIZE_URL: LOCAL_IDP_AUTHORIZE_URL,
    IDP_ISSUER: STUB_IDP_ISSUER,
    ...(o.renterSealSecret === undefined ? {} : { RENTER_SEAL_SECRET: o.renterSealSecret }),
    ...(o.alarmVars ?? {}),
    ...(o.mcpEnv ?? {}),
  };
  return [
    {
      ...base(o.scripts["payg-mcp"], o.outboundService),
      durableObjects: Object.fromEntries(
        Object.entries(MCP_ROLE.durableObjects).map(([b, className]) => [b, { className, useSQLite: true }]),
      ),
      serviceBindings: MCP_ROLE.serviceBindings,
      kvNamespaces: [...MCP_ROLE.kvNamespaces],
      bindings,
    },
    { ...base(o.scripts["payg-stub-idp"], o.outboundService), bindings: { STUB_IDP_SECRET: o.stubIdpSecret } },
  ];
}
