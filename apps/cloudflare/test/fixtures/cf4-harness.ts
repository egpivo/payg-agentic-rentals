// Node-side Miniflare harness for the CF-4 tests (Task 015, D-9(a): Miniflare's programmatic API from
// node:test). Builds the five role scripts, payg-mcp, the local stub IdP and the CF-4 test harness
// Worker into a private temp dir and starts them in workerd with in-memory storage. Local only: no
// Cloudflare account, no deploy, no remote bindings. Every Worker secret (INTROSPECT_MASTER,
// COMPOSITE_SEAL_SECRET, RENTER_SEAL_SECRET, STUB_IDP_SECRET) is random per run, kept in memory, never
// written anywhere. Every outbound request that escapes a Worker is recorded and refused (599).
//
// It also carries the remote-MCP client side of the tests:
// - `Browser`: the user's browser for the OAuth sign-in (consent page with the profile choice, the stub
//   IdP's sign-in page, the callback), with a cookie jar for the library's browser-binding cookies;
// - `connect()`: the MCP SDK client over Streamable HTTP with an OAuthClientProvider: Dynamic Client
//   Registration, PKCE, authorization code, then `initialize` (design §5.1 "MCP").
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { privateTempDir } from "../../../rental-server/test/helpers.ts";
import { type BuiltScript, buildMcpWorkers, buildWorkers } from "../../src/build.ts";
import { tenantOf } from "../../src/identity.ts";
import { LOCAL_MCP_ORIGIN, type McpLayoutOptions, mcpWorkers } from "../../src/mcp/mcp-layout.ts";
import { STUB_IDP_ISSUER } from "../../src/mcp/stub-idp-constants.ts";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS, roleWorkers } from "../../src/miniflare-options.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

export const MCP = LOCAL_MCP_ORIGIN;
export const tenantFor = (user: string) => tenantOf(STUB_IDP_ISSUER, user);

let cached: Promise<Record<string, BuiltScript>> | null = null;
/** One test build per test process. */
export function cf4Scripts() {
  cached ??= (async () => {
    const roles = await buildWorkers({ outDir: privateTempDir("payg-cf4-build-r-"), testBuild: true });
    const mcp = await buildMcpWorkers({
      outDir: privateTempDir("payg-cf4-build-m-"),
      testBuild: true,
      extra: { "payg-cf4-harness": join(HERE, "cf4-harness-worker.ts") },
    });
    return { ...roles, ...mcp };
  })();
  return cached;
}

export interface Cf4Options {
  /** null: start payg-mcp without RENTER_SEAL_SECRET (negative test). */
  renterSealSecret?: string | null;
  mcpEnv?: McpLayoutOptions["mcpEnv"];
  alarmVars?: McpLayoutOptions["alarmVars"];
}

export async function startCf4(opts: Cf4Options = {}) {
  const scripts = await cf4Scripts();
  const outbound: string[] = [];
  const outboundService = (req: Request) => {
    outbound.push(req.url);
    return new Response("CF-4 test harness: outbound network refused", { status: 599 });
  };
  const renterSealSecret = opts.renterSealSecret === null ? undefined : (opts.renterSealSecret ?? randomBytes(32).toString("base64url"));
  const h = scripts["payg-cf4-harness"];
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: h.name,
          modules: true,
          scriptPath: h.path,
          modulesRoot: dirname(h.path),
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: COMPATIBILITY_FLAGS,
          outboundService,
          durableObjects: { RENTER: { className: "RenterDO", scriptName: "payg-mcp", useSQLite: true } },
          serviceBindings: {
            MCP: "payg-mcp",
            IDP_WEB: "payg-stub-idp",
            COMPOSITE: "payg-composite",
            FACILITATOR: "payg-mock-facilitator",
            PROVIDER_INTERNAL: { name: "payg-provider", entrypoint: "ProviderInternal" },
          },
        },
        ...mcpWorkers({
          scripts,
          renterSealSecret,
          stubIdpSecret: randomBytes(32).toString("base64url"),
          mcpEnv: opts.mcpEnv,
          alarmVars: opts.alarmVars,
          outboundService,
        }),
        ...roleWorkers({
          scripts,
          introspectMaster: randomBytes(32).toString("base64url"),
          compositeSealSecret: randomBytes(32).toString("base64url"),
          alarmVars: { RECONCILE_INTERVAL_MS: "500" },
          outboundService,
        }),
      ],
    } as any),
  );
  await mf.ready;
  const fetch = (url: string | URL, init?: RequestInit) => mf.dispatchFetch(String(url), init as any) as unknown as Promise<Response>;
  const getJson = async (url: string) => (await (await fetch(url)).json()) as any;
  const enc = (v: unknown) => encodeURIComponent(JSON.stringify(v));
  const renter = (name: string, op: string, ...args: unknown[]) =>
    getJson(`http://harness/renter?renter=${encodeURIComponent(name)}&op=${op}${args.length ? `&arg=${enc(args)}` : ""}`);
  return {
    mf,
    outbound,
    fetch,
    renterSealSecret,
    renter,
    op: (kind: "provider" | "composite" | "facilitator", tenant: string, id: string, name: string, arg?: unknown) =>
      getJson(`http://harness/op?kind=${kind}&tenant=${tenant}&id=${id}&op=${name}${arg === undefined ? "" : `&arg=${enc(arg)}`}`),
    evidence: (tenant: string) => getJson(`http://harness/evidence?tenant=${tenant}`),
    hold: (tenant: string, count = 1) => getJson(`http://harness/hold?tenant=${tenant}&count=${count}`),
    release: (tenant: string) => getJson(`http://harness/release?tenant=${tenant}`),
    close: () => mf.dispose(),
  };
}

export type Cf4 = Awaited<ReturnType<typeof startCf4>>;

/** The user's browser: follows the sign-in by hand (redirect: manual) and keeps cookies. */
export class Browser {
  private readonly jar = new Map<string, string>();
  constructor(private readonly cf: Cf4) {}

  async go(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await this.cf.fetch(url, { ...init, headers, redirect: "manual" });
    for (const c of (res.headers as any).getSetCookie?.() ?? []) {
      const [pair] = String(c).split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (/max-age=0|expires=thu, 01 jan 1970/i.test(c) || value === "") this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }

  /**
   * Sign in at the authorization URL: consent page (pick the profile) -> stub IdP (pick the user) ->
   * callback -> the client's redirect URI. Returns the final redirect (code or error).
   */
  async authorize(authUrl: string, user: string, profile: "demo" | "readonly", decision: "approve" | "deny" = "approve") {
    const page = await this.go(authUrl);
    const html = await page.text();
    if (page.status !== 200) throw new Error(`consent page: ${page.status} ${html.slice(0, 200)}`);
    const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
    if (!handle) throw new Error("consent page has no handle");
    const form = new URLSearchParams({ handle: handle.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))), profile, decision });
    const post = await this.go(`${MCP}/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: MCP },
      body: form.toString(),
    });
    let loc = post.headers.get("location");
    if (post.status !== 302 || !loc) throw new Error(`consent post: ${post.status} ${await post.text()}`);
    if (decision === "deny") return new URL(loc);
    const idp = new URL(loc);
    idp.searchParams.set("user", user);
    const signIn = await this.go(idp.toString());
    loc = signIn.headers.get("location");
    if (signIn.status !== 302 || !loc) throw new Error(`stub IdP: ${signIn.status} ${await signIn.text()}`);
    const cb = await this.go(loc);
    loc = cb.headers.get("location");
    if (cb.status !== 302 || !loc) throw new Error(`callback: ${cb.status} ${await cb.text()}`);
    return new URL(loc);
  }
}

export const REDIRECT_URI = "http://127.0.0.1:6274/oauth/callback";

/** In-memory OAuthClientProvider for the MCP SDK client (a "public" MCP client, PKCE, DCR). */
export class TestOAuthProvider implements OAuthClientProvider {
  info: OAuthClientInformationMixed | undefined;
  saved: OAuthTokens | undefined;
  verifier = "";
  authUrl: URL | null = null;
  get redirectUrl() {
    return REDIRECT_URI;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "cf4-test-client",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(i: OAuthClientInformationMixed) {
    this.info = i;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(t: OAuthTokens) {
    this.saved = t;
  }
  redirectToAuthorization(u: URL) {
    this.authUrl = u;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
}

export interface McpSession {
  client: Client;
  transport: StreamableHTTPClientTransport;
  provider: TestOAuthProvider;
  /** Call a tool; returns the PAYG envelope ({ok, mode, data} | {ok:false, code, ...}). */
  call(name: string, args?: Record<string, unknown>): Promise<any>;
  tools(): Promise<string[]>;
  close(): Promise<void>;
}

function session(client: Client, transport: StreamableHTTPClientTransport, provider: TestOAuthProvider): McpSession {
  return {
    client,
    transport,
    provider,
    async call(name, args = {}) {
      const r: any = await client.callTool({ name, arguments: args });
      const text = r.content?.[0]?.text;
      return text ? JSON.parse(text) : r;
    },
    async tools() {
      return (await client.listTools()).tools.map((t) => t.name).sort();
    },
    close: () => client.close(),
  };
}

/** Open an MCP session with an existing provider (tokens already saved). */
export async function reconnect(cf: Cf4, provider: TestOAuthProvider): Promise<McpSession> {
  const transport = new StreamableHTTPClientTransport(new URL(`${MCP}/mcp`), { authProvider: provider, fetch: cf.fetch as any });
  const client = new Client({ name: "cf4-test-client", version: "0.0.0" });
  await client.connect(transport);
  return session(client, transport, provider);
}

/** Full remote sign-in: DCR + PKCE + consent (profile) + stub IdP (user), then an MCP session. */
export async function connect(
  cf: Cf4,
  user: string,
  profile: "demo" | "readonly",
  provider = new TestOAuthProvider(),
): Promise<McpSession> {
  const first = new StreamableHTTPClientTransport(new URL(`${MCP}/mcp`), { authProvider: provider, fetch: cf.fetch as any });
  const c0 = new Client({ name: "cf4-test-client", version: "0.0.0" });
  try {
    await c0.connect(first);
    return session(c0, first, provider); // already authorized
  } catch (e) {
    if (!(e instanceof UnauthorizedError)) throw e;
  }
  if (!provider.authUrl) throw new Error("no authorization URL");
  const back = await new Browser(cf).authorize(provider.authUrl.toString(), user, profile);
  const code = back.searchParams.get("code");
  if (!code) throw new Error(`sign-in failed: ${back}`);
  await first.finishAuth(code);
  return reconnect(cf, provider);
}
