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
//   - `/api/*`: the dashboard's GET routes. The remote MCP (payg-mcp, RenterDO, OAuth) is not part of
//     this deployment. With PAYG_DEMO_DATA=1 (MOCK only) they are answered by the MOCK demo renter
//     (demo-seed.ts: DemoRenterDO, seeded lazily by its own alarm on the first read, through the
//     ordinary rental protocol of the providers in this script). Otherwise they answer
//     `RENTER_NOT_FOUND` (MOCK envelope). Either way the front only reads: no route writes.
//   - `/healthz`: a read of every primitive's and composite's catalogue through the router, as a fixed
//     probe tenant, plus the mock facilitator's `supported` answer. It creates no rental and no payment.
//   - `/demo/*` (PAYG_PUBLIC_DEMO=1 only, otherwise 404): the PUBLIC read-only demo view, the only paths
//     that answer without the Access headers (and that ignore them: a forged or real Access header never
//     turns a public request into an owner request). Fixed allow-list: the dashboard's five static files
//     and four GET API routes, answered by DemoRenterDO.publicRead from its stored, sanitized snapshot
//     (public-view.ts): no seeding, no provider or facilitator call, no write. Public aliases instead of
//     rental/payment/tx ids. Cache API (30 s API, 5 min files) and a per-isolate, per-IP request budget
//     bound the work; the zone rate-limit rule of docs/operations/cf6w-public-demo.md is the real limit.
//     It is reachable from the internet only through the Access Bypass application for
//     payg.egpivo.dev/demo that the owner adds (same runbook); every other path stays behind Access.
//   - Everything else, including every remote MCP / OAuth path (/mcp, /authorize, /token, /register,
//     /.well-known/oauth-*, /login, /callback), is 404.
// - MOCK only: the env must say PAYG_DEPLOY_ENV=staging and PAYG_PAYMENT_MODE=mock; any live, settlement
//   URL, signer or remote MCP setting, or a missing/short secret, refuses every request (503 + code).
//   The fetch guard refuses every URL fetch at module load; the only outbound paths are the self
//   service bindings and ASSETS.
import { installFetchGuard, refusalResponse } from "../fetch-guard.ts";
import { canonicalUrl, tenantConfinedFetch, tenantOf } from "../identity.ts";
import { COMPOSITES, PROVIDERS } from "../topology.ts";
import { DEMO_RENTER_NAME, type DemoRoute } from "./demo-seed.ts";
import type { PublicRoute } from "./public-view.ts";
import { assertStagingEnv, type StagingEnv } from "./staging-env.ts";

export { CompositeDO, default as CompositeEntry } from "../composite-worker.ts";
export { DeviceDO, default as DeviceEntry } from "../device-worker.ts";
export { default as MockFacilitator, MockFacilitatorDO } from "../mock-facilitator-worker.ts";
export { default as ProviderEntry, ProviderDO, ProviderInternal } from "../provider-worker.ts";
export { default as Router } from "../router-worker.ts";

installFetchGuard();

export { DemoRenterDO } from "./demo-seed.ts";
export { assertStagingEnv, type StagingEnv } from "./staging-env.ts";

const MODE = "MOCK";
const JWT_RE = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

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

/** The public demo view (PAYG_PUBLIC_DEMO=1). Not exported: a Worker module exports handlers only. */
const PUBLIC_PREFIX = "/demo";
const PUBLIC_STATIC: Record<string, { file: string; type: string }> = {
  "/demo/": STATIC["/"],
  "/demo/index.html": STATIC["/index.html"],
  "/demo/app.js": STATIC["/app.js"],
  "/demo/present.js": STATIC["/present.js"],
  "/demo/app.css": STATIC["/app.css"],
};
const PUBLIC_API_CACHE = "public, max-age=30";
const PUBLIC_FILE_CACHE = "public, max-age=300";
/** Per isolate and client IP: requests per window (the dashboard polls ~48/min per open tab). */
const PUBLIC_RATE = { windowMs: 60_000, max: 300, maxClients: 10_000 } as const;
const buckets = new Map<string, { start: number; n: number }>();

/** Best effort (one isolate's view); returns the seconds to wait, or 0 when the request may go on. */
function rateLimited(client: string, now: number): number {
  let b = buckets.get(client);
  if (!b || now - b.start >= PUBLIC_RATE.windowMs) {
    if (!b && buckets.size >= PUBLIC_RATE.maxClients) buckets.clear(); // bounded memory
    b = { start: now, n: 0 };
    buckets.set(client, b);
  }
  b.n++;
  return b.n > PUBLIC_RATE.max ? Math.max(1, Math.ceil((b.start + PUBLIC_RATE.windowMs - now) / 1000)) : 0;
}

function respond(status: number, type: string, body: string | ArrayBuffer | null, extra: Record<string, string> = {}) {
  return new Response(body, { status, headers: { ...SECURITY_HEADERS, ...(body === null ? {} : { "Content-Type": type }), ...extra } });
}
const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  respond(status, "application/json; charset=utf-8", JSON.stringify(body), extra);
const fail = (status: number, code: string, message: string, extra: Record<string, string> = {}) =>
  json(status, { ok: false, mode: MODE, code, message }, extra);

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

/**
 * The dashboard's GET API routes (same paths and query as the Node dashboard); null: not an API path.
 * The query is validated by the demo renter (invalid: 400 BAD_REQUEST).
 */
function apiRoute(url: URL): DemoRoute | null {
  const path = url.pathname;
  if (path === "/api/policy") return { kind: "policy" };
  if (path === "/api/rentals") {
    const q = url.searchParams;
    const limit = q.get("limit");
    return {
      kind: "rentals",
      category: q.get("category") ?? undefined,
      cursor: q.get("cursor") ?? undefined,
      limit: limit === null ? undefined : /^[0-9]{1,2}$/.test(limit) ? Number(limit) : Number.NaN,
    };
  }
  const m = /^\/api\/rentals\/([^/]+)\/(composition|payments)$/.exec(path);
  if (!m) return null;
  try {
    const rentalId = decodeURIComponent(m[1]);
    return ID.test(rentalId) ? { kind: m[2] as "composition" | "payments", rentalId } : null;
  } catch {
    return null;
  }
}

async function api(env: StagingEnv, demoData: boolean, route: DemoRoute): Promise<Response> {
  if (!demoData)
    return json(200, {
      ok: false,
      mode: MODE,
      code: "RENTER_NOT_FOUND",
      message: "no renter in staging: the remote MCP is not deployed and the MOCK demo renter is off (PAYG_DEMO_DATA)",
      retryable: false,
    });
  try {
    const r = await env.DEMO_RENTER.get(env.DEMO_RENTER.idFromName(DEMO_RENTER_NAME)).read(route);
    return respond(r.status, "application/json; charset=utf-8", r.body);
  } catch {
    return json(503, {
      ok: false,
      mode: MODE,
      code: "DEMO_RENTER_UNAVAILABLE",
      message: "the demo renter did not answer",
      retryable: true,
    });
  }
}

/**
 * The public API routes under /demo/api/ (no cursor: the public list is one page). Any other query
 * parameter, or one on a route that takes none, is a 400, so the cache key space stays small.
 * null: not a public API path; "bad": a public API path with an invalid query.
 */
function publicApiRoute(url: URL): PublicRoute | "bad" | null {
  const path = url.pathname;
  const keys = [...url.searchParams.keys()];
  if (path === "/demo/api/policy") return keys.length ? "bad" : { kind: "policy" };
  if (path === "/demo/api/rentals") {
    if (keys.some((k) => k !== "category" && k !== "limit") || new Set(keys).size !== keys.length) return "bad";
    const q = url.searchParams;
    const limit = q.get("limit");
    if (limit !== null && !/^[0-9]{1,2}$/.test(limit)) return "bad";
    return { kind: "rentals", category: q.get("category") ?? undefined, limit: limit === null ? undefined : Number(limit) };
  }
  const m = /^\/demo\/api\/rentals\/([A-Za-z0-9-]{1,64})\/(composition|payments)$/.exec(path);
  if (!m) return null;
  return keys.length ? "bad" : { kind: m[2] as "composition" | "payments", rentalId: m[1] };
}

const withHeaders = (res: Response, extra: Record<string, string>) => {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
};

/** Cache API (Workers: caches.default on the custom domain; absent: no caching). */
const edgeCache = (): { match(k: Request): Promise<Response | undefined>; put(k: Request, r: Response): Promise<void> } | null =>
  ((globalThis as any).caches?.default as any) ?? null;

async function publicHandle(
  req: Request,
  env: StagingEnv,
  ctx: ExecutionContextLike | undefined,
  cfg: { origin: string; publicDemo: boolean },
  url: URL,
) {
  if (!cfg.publicDemo) return fail(404, "NOT_FOUND", "no such route");
  if (req.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "read-only public demo: GET only", { Allow: "GET" });
  const reqOrigin = req.headers.get("origin");
  if (reqOrigin !== null && reqOrigin !== cfg.origin) return fail(403, "FORBIDDEN_ORIGIN", "cross-origin requests are not allowed");
  const wait = rateLimited(req.headers.get("cf-connecting-ip") ?? "unknown", Date.now());
  if (wait > 0) return fail(429, "RATE_LIMITED", "too many requests to the public demo; retry later", { "Retry-After": String(wait) });
  const path = url.pathname;
  const pub = { "X-Robots-Tag": "noindex, nofollow" };
  if (path === PUBLIC_PREFIX) return respond(308, "", null, { ...pub, Location: "/demo/" });
  const st = PUBLIC_STATIC[path];
  if (st) {
    const res = await env.ASSETS.fetch(new Request(`${cfg.origin}${st.file}`));
    if (!res.ok) return fail(500, "INTERNAL", "dashboard assets missing");
    return respond(200, st.type, await res.arrayBuffer(), { ...pub, "Cache-Control": PUBLIC_FILE_CACHE });
  }
  const route = publicApiRoute(url);
  if (route === null) return fail(404, "NOT_FOUND", "no such route", pub);
  if (route === "bad") return fail(400, "BAD_REQUEST", "invalid query", pub);
  // Canonical cache key: only the validated route, never a header or an unvalidated parameter.
  const qp = new URLSearchParams();
  if (route.kind === "rentals") {
    if (route.category !== undefined) qp.set("category", route.category);
    if (route.limit !== undefined) qp.set("limit", String(route.limit));
  }
  const q = qp.toString();
  const key = new Request(`${cfg.origin}${path}${q ? `?${q}` : ""}`);
  const cache = edgeCache();
  const hit = cache ? await cache.match(key).catch(() => undefined) : undefined;
  if (hit) return withHeaders(hit, SECURITY_HEADERS_PUBLIC_API);
  let r: { status: number; body: string };
  try {
    r = await env.DEMO_RENTER.get(env.DEMO_RENTER.idFromName(DEMO_RENTER_NAME)).publicRead(route);
  } catch {
    return json(
      503,
      { ok: false, mode: MODE, code: "DEMO_RENTER_UNAVAILABLE", message: "the demo renter did not answer", retryable: true },
      pub,
    );
  }
  const res = respond(r.status, "application/json; charset=utf-8", r.body, r.status === 200 ? SECURITY_HEADERS_PUBLIC_API : pub);
  if (cache && r.status === 200) {
    const put = cache.put(key, res.clone()).catch(() => undefined);
    if (ctx) ctx.waitUntil(put);
    else await put;
  }
  return res;
}

interface ExecutionContextLike {
  waitUntil(p: Promise<unknown>): void;
}
const SECURITY_HEADERS_PUBLIC_API = { "X-Robots-Tag": "noindex, nofollow", "Cache-Control": PUBLIC_API_CACHE };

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

async function handle(req: Request, env: StagingEnv, ctx?: ExecutionContextLike): Promise<Response> {
  let cfg: { origin: string; allowed: string[]; demoData: boolean; publicDemo: boolean };
  try {
    cfg = assertStagingEnv(env);
  } catch (e) {
    return refusalResponse(e);
  }
  const url = new URL(req.url);
  if (url.origin !== cfg.origin) return fail(403, "FORBIDDEN_HOST", "unexpected Host header");
  // The public demo view is decided by the path alone, before (and regardless of) the Access headers.
  if (url.pathname === PUBLIC_PREFIX || url.pathname.startsWith(`${PUBLIC_PREFIX}/`)) return publicHandle(req, env, ctx, cfg, url);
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
  const route = apiRoute(url);
  if (route) return api(env, cfg.demoData, route);
  return fail(404, "NOT_FOUND", "no such route");
}

export default {
  async fetch(req: Request, env: StagingEnv, ctx?: ExecutionContextLike): Promise<Response> {
    const started = Date.now();
    const res = await handle(req, env, ctx);
    // Method and status only: no path, no query, no identity, no header value.
    console.log(JSON.stringify({ level: "info", event: "staging.http", method: req.method, status: res.status, ms: Date.now() - started }));
    return res;
  },
};
