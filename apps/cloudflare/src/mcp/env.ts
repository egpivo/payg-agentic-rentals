// Bindings of the payg-mcp script (Task 015 CF-4, design §2.1 bindings table). Types only.
import type { DurableObjectNamespace, Fetcher, Stub } from "cloudflare:workers";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { RenterDO } from "./renter-do.ts";
import type { McpSessionDO } from "./session-do.ts";
import type { StubIdpRpc } from "./stub-idp-worker.ts";

export interface McpEnv {
  RENTER_DO: DurableObjectNamespace<RenterDO>;
  MCP_SESSION: DurableObjectNamespace<McpSessionDO>;
  /** The only outbound path: rental protocol over HTTP to the renter's own tenant (tenantConfinedFetch). */
  ROUTER: Fetcher;
  /** Upstream identity provider. Locally the stub IdP Worker over RPC (no URL, no network). */
  IDP: Stub<StubIdpRpc>;
  /** Browser-facing sign-in page of the upstream IdP (a URL the user's browser opens; never fetched here). */
  IDP_AUTHORIZE_URL: string;
  /** Public origin of this MCP (OAuth issuer and resource `<origin>/mcp`); e.g. https://mcp.payg.test locally. */
  MCP_ORIGIN: string;
  /** The issuer the IdP must report for a sign-in to be accepted (tenant = hash(iss, sub)). */
  IDP_ISSUER: string;
  /** workers-oauth-provider storage (grants, hashed tokens, clients). */
  OAUTH_KV: unknown;
  /** Worker secret: the HKDF input of every renter's MOCK-key sealing key (D-2 condition 2). */
  RENTER_SEAL_SECRET: string;
  /** Injected by OAuthProvider for the default handler. */
  OAUTH_PROVIDER: OAuthHelpers;
  [k: string]: unknown;
}
