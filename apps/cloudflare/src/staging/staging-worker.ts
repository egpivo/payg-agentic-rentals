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
//   - Public read-only mode (PAYG_PUBLIC_READONLY=1, default off): only that Access-header check is
//     skipped, for owner-approved public viewing once the owner removes Access
//     (docs/operations/cf6w-workers-deploy.md "Public read-only mode"). Every other check below stays.
//   - The dashboard's static files (Workers Static Assets, run_worker_first, fixed allow-list), the
//     landing page at /, the interactive pitch deck at /pitch (pitch.js, pitch.css) with its slide images and PDF, and the brand icons.
//   - `/api/*`: the dashboard's GET routes. The remote MCP (payg-mcp, RenterDO, OAuth) is not part of
//     this deployment. With PAYG_DEMO_DATA=1 (MOCK only) they are answered by the MOCK demo renter
//     (demo-seed.ts: DemoRenterDO, seeded lazily by its own alarm on the first read, through the
//     ordinary rental protocol of the providers in this script). Otherwise they answer
//     `RENTER_NOT_FOUND` (MOCK envelope). Either way the front only reads: no route writes.
//   - `/healthz`: a read of every primitive's and composite's catalogue through the router, as a fixed
//     probe tenant, plus the mock facilitator's `supported` answer. It creates no rental and no payment.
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
import { PITCH_SLIDE_COUNT } from "./pitch-assets.ts";
import { assertStagingEnv, EVIDENCE_URL, type StagingEnv } from "./staging-env.ts";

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
const STATIC: Record<string, { file: string; type: string; disposition?: string }> = {
  "/": { file: "/landing.html", type: "text/html; charset=utf-8" },
  "/pitch": { file: "/pitch.html", type: "text/html; charset=utf-8" },
  "/payg-pitch-deck.pdf": {
    file: "/payg-pitch-deck.pdf",
    type: "application/pdf",
    disposition: 'attachment; filename="payg-pitch-deck.pdf"',
  },
  ...Object.fromEntries(
    Array.from({ length: PITCH_SLIDE_COUNT }, (_, i) => [`/slide-${i + 1}.png`, { file: `/slide-${i + 1}.png`, type: "image/png" }]),
  ),
  "/landing.css": { file: "/landing.css", type: "text/css; charset=utf-8" },
  "/pitch.css": { file: "/pitch.css", type: "text/css; charset=utf-8" },
  "/pitch.js": { file: "/pitch.js", type: "text/javascript; charset=utf-8" },
  "/dashboard": { file: "/index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "/index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "/app.js", type: "text/javascript; charset=utf-8" },
  "/present.js": { file: "/present.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { file: "/app.css", type: "text/css; charset=utf-8" },
  "/favicon.ico": { file: "/favicon.ico", type: "image/x-icon" },
  "/favicon-16.png": { file: "/favicon-16.png", type: "image/png" },
  "/favicon-32.png": { file: "/favicon-32.png", type: "image/png" },
  "/apple-touch-icon.png": { file: "/apple-touch-icon.png", type: "image/png" },
  "/icon-512.png": { file: "/icon-512.png", type: "image/png" },
  "/og-image.png": { file: "/og-image.png", type: "image/png" },
};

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
  let cfg: { origin: string; allowed: string[]; demoData: boolean; publicReadonly: boolean };
  try {
    cfg = assertStagingEnv(env);
  } catch (e) {
    return refusalResponse(e);
  }
  const url = new URL(req.url);
  if (url.origin !== cfg.origin) return fail(403, "FORBIDDEN_HOST", "unexpected Host header");
  if (!cfg.publicReadonly && !accessAllowed(req, cfg.allowed, Math.floor(Date.now() / 1000)))
    return fail(403, "ACCESS_REQUIRED", "sign in through Cloudflare Access with an allowed identity");
  if (req.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "read-only staging: GET only", { Allow: "GET" });
  const reqOrigin = req.headers.get("origin");
  if (reqOrigin !== null && reqOrigin !== cfg.origin) return fail(403, "FORBIDDEN_ORIGIN", "cross-origin requests are not allowed");

  const path = url.pathname;
  const st = STATIC[path];
  if (st) {
    const res = await env.ASSETS.fetch(new Request(`${cfg.origin}${st.file}`));
    if (!res.ok) return fail(500, "INTERNAL", "dashboard assets missing");
    return respond(200, st.type, await res.arrayBuffer(), st.disposition ? { "Content-Disposition": st.disposition } : {});
  }
  if (path === "/evidence") return respond(302, "", null, { Location: EVIDENCE_URL });
  if (path === "/healthz") return health(env);
  const route = apiRoute(url);
  if (route) return api(env, cfg.demoData, route);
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
