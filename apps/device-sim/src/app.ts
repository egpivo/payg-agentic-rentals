// Simulated exclusive test instrument. Every operation introspects the token LIVE with the
// rental server; validity is never cached. Tokens are never logged.
import { createHash } from "node:crypto";
import { Hono } from "hono";

export interface DeviceSpec {
  resourceId: string;
  model: string;
  firmware: string;
  operations: string[];
}

export interface DeviceOptions {
  rentalServerUrl: string;
  introspectSecret: string;
  devices: DeviceSpec[];
  /** Injected for tests (e.g. the rental app's in-process fetch). */
  fetchImpl?: typeof fetch;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

export const DEFAULT_DEVICES: DeviceSpec[] = [
  { resourceId: "dev-scope-01", model: "SIM-OSC-2000", firmware: "1.0.0-sim", operations: ["measure", "self_test"] },
];

/** Deterministic reading: seed = sha256(rentalId:sequence). */
export function simulate(op: string, rentalId: string, sequence: number) {
  const h = createHash("sha256").update(`${rentalId}:${sequence}`).digest();
  if (op === "self_test") return { status: "pass", checks: ["adc", "trigger", "timebase"], code: h[0] % 16 };
  const vpp = Math.round((3 + (h[0] / 255) * 0.5) * 100) / 100;
  const freqHz = Math.round((1000 + (h[1] - 128) / 100) * 100) / 100;
  return { vpp, freqHz, channel: 1 };
}

export function createDeviceApp(opts: DeviceOptions) {
  const app = new Hono();
  const doFetch = opts.fetchImpl ?? fetch;
  const log = opts.log ?? (() => {});
  const devices = new Map(opts.devices.map((d) => [d.resourceId, d]));
  const sequences = new Map<string, number>();

  app.get("/device/:resourceId/status", async (c) => {
    const d = devices.get(c.req.param("resourceId"));
    if (!d) return c.json({ error: "NOT_FOUND" }, 404);
    let busy: boolean | null = null;
    try {
      const r = await doFetch(`${opts.rentalServerUrl}/resources/${encodeURIComponent(d.resourceId)}`);
      if (r.ok) busy = !((await r.json()) as { available: boolean }).available;
    } catch {
      busy = null;
    }
    return c.json({ resourceId: d.resourceId, busy, model: d.model, firmware: d.firmware });
  });

  app.post("/device/:resourceId/operations", async (c) => {
    const d = devices.get(c.req.param("resourceId"));
    if (!d) return c.json({ error: "NOT_FOUND" }, 404);
    const auth = c.req.header("Authorization") ?? "";
    const m = /^Bearer (\S+)$/.exec(auth);
    if (!m) return c.json({ error: "UNAUTHORIZED", message: "Bearer access token required" }, 401);
    let body: { op?: unknown; operation?: unknown } = {};
    try {
      body = await c.req.json();
    } catch {}
    const op = (body.operation ?? body.op) as string;
    if (typeof op !== "string" || !d.operations.includes(op)) return c.json({ error: "UNSUPPORTED_OPERATION" }, 422);

    // Live introspection on every call.
    let intro: { active: boolean; rentalId?: string; reason?: string };
    try {
      const r = await doFetch(`${opts.rentalServerUrl}/internal/introspect`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Introspect-Secret": opts.introspectSecret },
        body: JSON.stringify({ token: m[1], resourceId: d.resourceId }),
      });
      if (!r.ok) throw new Error(`introspect ${r.status}`);
      intro = (await r.json()) as typeof intro;
    } catch (e) {
      log("device.introspect_error", { resourceId: d.resourceId, error: (e as Error).message });
      return c.json({ error: "INTROSPECTION_UNAVAILABLE" }, 503);
    }
    if (!intro.active || !intro.rentalId) {
      const code = intro.reason === "wrong_resource" ? "WRONG_RESOURCE" : "RENTAL_NOT_ACTIVE";
      log("device.denied", { resourceId: d.resourceId, reason: intro.reason });
      return c.json({ error: code }, 403);
    }
    const seq = (sequences.get(intro.rentalId) ?? 0) + 1;
    sequences.set(intro.rentalId, seq);
    log("device.operation", { resourceId: d.resourceId, rentalId: intro.rentalId, op, sequence: seq });
    return c.json({
      operation: op,
      result: simulate(op, intro.rentalId, seq),
      sequence: seq,
      rentalId: intro.rentalId,
      at: Math.floor(Date.now() / 1000),
    });
  });
  return app;
}
