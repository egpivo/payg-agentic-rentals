// Hono HTTP API (docs/architecture/agent-provider-interaction.md §1).
// Payment routes are plain handlers using manual facilitator settlement; no x402 middleware.
import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { HEADER_PAYMENT_SIGNATURE } from "./payments.ts";
import type { RentalService } from "./service.ts";
import type { HttpResult, Logger } from "./util.ts";

export interface AppOptions {
  service: RentalService;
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

  app.get("/resources", (c) => send(c, service.listResources()));
  app.get("/resources/:resourceId", (c) => send(c, service.getResource(c.req.param("resourceId"))));
  app.post("/rentals", async (c) =>
    send(c, service.reserve(await body(c), agentRefOf(c.req.header("X-Agent-Ref")), c.req.header("X-Renter-Key"))),
  );
  app.post("/rentals/:rentalId/activate", async (c) =>
    send(
      c,
      await service.activate(c.req.param("rentalId"), c.req.header("X-Renter-Key"), c.req.header(HEADER_PAYMENT_SIGNATURE), c.req.url),
    ),
  );
  app.get("/rentals/:rentalId", (c) => send(c, service.view(c.req.param("rentalId"), c.req.header("X-Renter-Key"))));
  app.post("/rentals/:rentalId/renewals", async (c) =>
    send(c, service.quoteRenewal(c.req.param("rentalId"), c.req.header("X-Renter-Key"), await body(c))),
  );
  app.post("/renewals/:renewalId/pay", async (c) =>
    send(
      c,
      await service.payRenewal(c.req.param("renewalId"), c.req.header("X-Renter-Key"), c.req.header(HEADER_PAYMENT_SIGNATURE), c.req.url),
    ),
  );
  app.post("/rentals/:rentalId/access-token/rotate", (c) =>
    send(c, service.rotateAccessToken(c.req.param("rentalId"), c.req.header("X-Renter-Key"))),
  );
  app.post("/rentals/:rentalId/release", (c) => send(c, service.release(c.req.param("rentalId"), c.req.header("X-Renter-Key"))));
  app.post("/internal/introspect", async (c) => {
    const secret = c.req.header("X-Introspect-Secret") ?? "";
    if (!safeEqual(secret, introspectSecret)) return c.json({ error: "UNAUTHORIZED" }, 401);
    const b = await body(c);
    return send(c, service.introspect(b.token, b.resourceId));
  });

  app.onError((err, c) => {
    log.warn("http.error", { path: c.req.path, error: err.message.slice(0, 200) });
    return c.json({ error: "INTERNAL", message: "internal error" }, 500);
  });
  return app;
}
