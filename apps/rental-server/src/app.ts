// Hono HTTP API (docs/architecture/agent-provider-interaction.md §1).
// Payment routes are plain handlers using manual facilitator settlement; no x402 middleware.
import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { HEADER_PAYMENT_SIGNATURE } from "./payments.ts";
import type { HttpResult, Logger } from "./util.ts";

type Res = HttpResult | Promise<HttpResult>;

/**
 * The ordinary rental protocol (docs/architecture/agent-provider-interaction.md §1). RentalService
 * implements it for primitive resources; a Composite Provider implements the same interface, so a
 * customer (or another composite) needs no composite-specific client.
 */
export interface RentalProtocol {
  listResources(): Res;
  getResource(resourceId: string): Res;
  reserve(input: Record<string, unknown>, agentRef: string, renterKey: string | undefined): Res;
  activate(rentalId: string, renterKey: string | undefined, header: string | undefined, url: string): Res;
  view(rentalId: string, renterKey: string | undefined): Res;
  quoteRenewal(rentalId: string, renterKey: string | undefined, input: Record<string, unknown>): Res;
  payRenewal(renewalId: string, renterKey: string | undefined, header: string | undefined, url: string): Res;
  /**
   * Token recovery (A3-P1-1 / I-1). REQUIRED for every provider, primitive or composite: replace
   * the rental's single access token with a new one, invalidating the previous one at once.
   * renterKey-authenticated (401 missing, 404 wrong key or unknown rental); 409 unless the rental
   * is ACTIVE with its activation payment confirmed. Never pays, never signs; never logs the token.
   */
  rotateAccessToken(rentalId: string, renterKey: string | undefined): Res;
  release(rentalId: string, renterKey: string | undefined): Res;
  cancel(rentalId: string, renterKey: string | undefined): Res;
  introspect(token: unknown, resourceId: unknown): Res;
}

export interface AppOptions {
  service: RentalProtocol;
  introspectSecret: string;
  log: Logger;
}

const agentRefOf = (h: string | undefined) => (h ?? "anonymous").trim().slice(0, 64) || "anonymous";

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function createApp({ service, introspectSecret, log }: AppOptions) {
  const app = new Hono();
  const send = (c: any, r: HttpResult) => {
    for (const [k, v] of Object.entries(r.headers ?? {})) c.header(k, v);
    return c.json(r.body, r.status);
  };
  const body = async (c: any) => {
    try {
      return (await c.req.json()) as Record<string, unknown>;
    } catch {
      return {};
    }
  };

  // Access log: method, path, status, latency only. Never headers or bodies.
  app.use(async (c, next) => {
    const t = performance.now();
    await next();
    log.info("http", { method: c.req.method, path: c.req.path, status: c.res.status, ms: Math.round(performance.now() - t) });
  });

  app.get("/resources", async (c) => send(c, await service.listResources()));
  app.get("/resources/:resourceId", async (c) => send(c, await service.getResource(c.req.param("resourceId"))));
  app.post("/rentals", async (c) =>
    send(c, await service.reserve(await body(c), agentRefOf(c.req.header("X-Agent-Ref")), c.req.header("X-Renter-Key"))),
  );
  app.post("/rentals/:rentalId/activate", async (c) =>
    send(
      c,
      await service.activate(c.req.param("rentalId"), c.req.header("X-Renter-Key"), c.req.header(HEADER_PAYMENT_SIGNATURE), c.req.url),
    ),
  );
  app.get("/rentals/:rentalId", async (c) => send(c, await service.view(c.req.param("rentalId"), c.req.header("X-Renter-Key"))));
  app.post("/rentals/:rentalId/renewals", async (c) =>
    send(c, await service.quoteRenewal(c.req.param("rentalId"), c.req.header("X-Renter-Key"), await body(c))),
  );
  app.post("/renewals/:renewalId/pay", async (c) =>
    send(
      c,
      await service.payRenewal(c.req.param("renewalId"), c.req.header("X-Renter-Key"), c.req.header(HEADER_PAYMENT_SIGNATURE), c.req.url),
    ),
  );
  app.post("/rentals/:rentalId/access-token/rotate", async (c) =>
    send(c, await service.rotateAccessToken(c.req.param("rentalId"), c.req.header("X-Renter-Key"))),
  );
  app.post("/rentals/:rentalId/release", async (c) =>
    send(c, await service.release(c.req.param("rentalId"), c.req.header("X-Renter-Key"))),
  );
  app.post("/rentals/:rentalId/cancel", async (c) => send(c, await service.cancel(c.req.param("rentalId"), c.req.header("X-Renter-Key"))));
  app.post("/internal/introspect", async (c) => {
    const secret = c.req.header("X-Introspect-Secret") ?? "";
    if (!safeEqual(secret, introspectSecret)) return c.json({ error: "UNAUTHORIZED" }, 401);
    const b = await body(c);
    return send(c, await service.introspect(b.token, b.resourceId));
  });

  app.onError((err, c) => {
    log.warn("http.error", { path: c.req.path, error: err.message.slice(0, 200) });
    return c.json({ error: "INTERNAL", message: "internal error" }, 500);
  });
  return app;
}
