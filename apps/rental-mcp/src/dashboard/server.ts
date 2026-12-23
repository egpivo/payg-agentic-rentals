// Task 011 Phase 1B: the local dashboard's HTTP server. A thin GET-only layer over the SAME
// RentalReader the MCP read tools use (read-tools.ts): every /api response is exactly the
// read-tool envelope {ok, mode, data} / {ok:false, mode, code, message, retryable}. Nothing here
// derives a rental, payment or refund status.
//
// Security (docs/architecture/rental-visibility.md §7):
// - bound to 127.0.0.1 only (main.ts refuses anything else);
// - GET only: any other method (HEAD included) → 405;
// - Host must be this server's own loopback authority (DNS-rebinding guard) → else 403;
// - a cross-origin request (Origin of another site) → 403; no CORS headers are ever sent;
// - static files come from a fixed allow-list (no filesystem path is derived from the URL);
// - every API body passes through the redactor (renterKeys, tokens, signed bytes registered on load);
// - strict CSP (self only), no-store, nosniff, no referrer, no framing.
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger, Redactor } from "../log.ts";
import { RENTAL_CATEGORIES, type RentalCategory, type RentalReader } from "../read-tools.ts";
import { ToolError } from "../reservations.ts";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "public");
const STATIC: Record<string, { file: string; type: string }> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/present.js": { file: "present.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
};
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export interface DashboardOptions {
  reader: RentalReader;
  mode: string;
  redactor: Redactor;
  log: Logger;
  /** Port the server is actually bound to (for the Host check). */
  port: () => number;
}

export function dashboardHandler(o: DashboardOptions) {
  const files = Object.fromEntries(Object.entries(STATIC).map(([k, v]) => [k, { body: readFileSync(join(PUBLIC, v.file)), type: v.type }]));
  const send = (res: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}) => {
    res.writeHead(status, { "Content-Type": type, ...SECURITY_HEADERS, ...extra });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) =>
    send(res, status, "application/json; charset=utf-8", o.redactor.redact(JSON.stringify(body)), extra);

  const envelope = async (fn: () => Promise<unknown>) => {
    try {
      return { status: 200, body: { ok: true, mode: o.mode, data: await fn() } };
    } catch (e) {
      if (e instanceof ToolError)
        return { status: 200, body: { ok: false, mode: o.mode, code: e.code, message: e.message, retryable: e.retryable } };
      o.log.warn("dashboard.internal_error", { error: (e as Error)?.name ?? "Error" });
      return { status: 500, body: { ok: false, mode: o.mode, code: "INTERNAL", message: "internal error", retryable: true } };
    }
  };

  return async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? "";
    const started = performance.now();
    const done = (status: number) => o.log.info("dashboard.http", { method, status, ms: Math.round(performance.now() - started) });
    if (method !== "GET") {
      json(res, 405, { ok: false, mode: o.mode, code: "METHOD_NOT_ALLOWED", message: "read-only dashboard: GET only" }, { Allow: "GET" });
      return done(405);
    }
    const allowedHosts = new Set([`127.0.0.1:${o.port()}`, `localhost:${o.port()}`]);
    if (!allowedHosts.has(String(req.headers.host ?? ""))) {
      json(res, 403, { ok: false, mode: o.mode, code: "FORBIDDEN_HOST", message: "unexpected Host header" });
      return done(403);
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedHosts.has(origin.replace(/^http:\/\//, ""))) {
      json(res, 403, { ok: false, mode: o.mode, code: "FORBIDDEN_ORIGIN", message: "cross-origin requests are not allowed" });
      return done(403);
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const st = STATIC[path];
    if (st) {
      const f = files[path];
      send(res, 200, f.type, f.body);
      return done(200);
    }
    let r: { status: number; body: unknown } | null = null;
    if (path === "/api/rentals") {
      const category = url.searchParams.get("category") ?? undefined;
      const cursor = url.searchParams.get("cursor") ?? undefined;
      const limitRaw = url.searchParams.get("limit");
      const limit = limitRaw === null ? undefined : Number(limitRaw);
      if (
        (category !== undefined && !(RENTAL_CATEGORIES as readonly string[]).includes(category)) ||
        (cursor !== undefined && !ID.test(cursor)) ||
        (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50))
      )
        r = { status: 400, body: { ok: false, mode: o.mode, code: "BAD_REQUEST", message: "invalid query" } };
      else r = await envelope(() => o.reader.listRentals({ category: category as RentalCategory | undefined, cursor, limit }));
    } else if (path === "/api/policy") {
      r = await envelope(() => o.reader.getPolicy());
    } else {
      const m = /^\/api\/rentals\/([^/]+)\/(composition|payments)$/.exec(path);
      if (m) {
        let id: string | null;
        try {
          id = decodeURIComponent(m[1]);
        } catch (e) {
          if (!(e instanceof URIError)) throw e;
          id = null; // malformed percent-encoding → 400, never a crash
        }
        if (id === null || !ID.test(id))
          r = { status: 400, body: { ok: false, mode: o.mode, code: "BAD_REQUEST", message: "invalid rentalId" } };
        else r = await envelope(() => (m[2] === "composition" ? o.reader.getComposition(id) : o.reader.getPaymentEvidence(id)));
      }
    }
    if (!r) r = { status: 404, body: { ok: false, mode: o.mode, code: "NOT_FOUND", message: "no such route" } };
    json(res, r.status, r.body);
    return done(r.status);
  };
}
