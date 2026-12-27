// payg-device (Task 015 CF-2, design §2.1, D-4(b)): one script for the device role, no public route
// (reachable only through the payg-router), one `DeviceDO` per provider instance with a device and
// tenant (DO name `<tenant>/<providerId>`, canonical URL /t/<tenant>/d/<providerId>).
//
// DeviceDO runs the unchanged device simulator (`createDeviceApp`): every operation introspects the
// token live with its provider; validity is never cached. The simulator's HTTP calls to its provider
// are mapped onto RPC on the PROVIDER_INTERNAL binding (introspection and the status read only);
// anything else is refused. The introspection secret is derived per instance from the role master
// (secrets.ts). The per-rental sequence counter is the only state, in memory, as today.
import { DurableObject, type DurableObjectNamespace, type Stub, WorkerEntrypoint } from "cloudflare:workers";
import { Hono } from "hono";
import { createDeviceApp } from "../../device-sim/src/app.ts";
import { deviceSpecsOf } from "../../rental-server/src/provider-config.ts";
import { egressProbe } from "./egress-probe.ts";
import { assertMockOnlyEnv, installFetchGuard, refusalResponse } from "./fetch-guard.ts";
import { canonicalUrl, doName, type FetchFn, isInstanceId, isTenant, parseCanonical } from "./identity.ts";
import { notFound } from "./paths.ts";
import type { InternalResult, ProviderInternal } from "./provider-worker.ts";
import { introspectSecretFor, requireMaster } from "./secrets.ts";
import { hasDevice, providerConfig } from "./topology.ts";

installFetchGuard();

export interface DeviceEnv {
  DEVICE_DO: DurableObjectNamespace<DeviceDO>;
  PROVIDER_INTERNAL: Stub<ProviderInternal>;
  INTROSPECT_MASTER: string;
  [k: string]: unknown;
}

const asResponse = (r: InternalResult) => Response.json(r.body, { status: r.status });

/**
 * The device simulator's `fetchImpl`: only its own provider's canonical URL, only
 * POST /internal/introspect and GET /resources/:id, both as RPC. Everything else throws.
 */
export function providerRpcFetch(rpc: Stub<ProviderInternal>, tenant: string, id: string): FetchFn {
  return async (input, init) => {
    const req = new Request(input as any, init);
    const t = parseCanonical(req.url);
    if (t?.role !== "p" || t.tenant !== tenant || t.id !== id) throw new Error("device: refused a URL outside its own provider");
    if (req.method === "POST" && t.rest === "/internal/introspect") {
      const body = (await req.json().catch(() => ({}))) as { token?: unknown; resourceId?: unknown };
      return asResponse(await rpc.introspect(tenant, id, req.headers.get("X-Introspect-Secret") ?? "", body.token, body.resourceId));
    }
    const m = /^\/resources\/([^/]+)$/.exec(t.rest);
    if (req.method === "GET" && m) return asResponse(await rpc.resource(tenant, id, decodeURIComponent(m[1])));
    throw new Error("device: refused a provider call that is not introspection or a status read");
  };
}

export class DeviceDO extends DurableObject<DeviceEnv> {
  private wired: { name: string; app: Hono } | null = null;

  private instance(tenant: string, id: string) {
    const name = doName(tenant, id);
    if (this.wired) {
      if (this.wired.name !== name) throw Object.assign(new Error("DO name mismatch"), { code: "DO_NAME_MISMATCH" });
      return this.wired;
    }
    assertMockOnlyEnv(this.env);
    const master = requireMaster(this.env.INTROSPECT_MASTER, "INTROSPECT_MASTER");
    const cfg = providerConfig(id);
    if (!cfg?.device) throw Object.assign(new Error("unknown device"), { code: "NOT_FOUND" });
    const device = createDeviceApp({
      rentalServerUrl: canonicalUrl(tenant, "p", id),
      introspectSecret: introspectSecretFor(master, tenant, id),
      devices: deviceSpecsOf(cfg),
      fetchImpl: providerRpcFetch(this.env.PROVIDER_INTERNAL, tenant, id) as typeof fetch,
      log: (event, fields) => console.log(JSON.stringify({ t: new Date().toISOString(), scope: `device:${id}`, event, ...fields })),
    });
    const root = new Hono();
    root.route(`/t/${tenant}/d/${id}`, device);
    root.notFound(() => notFound());
    this.wired = { name, app: root };
    return this.wired;
  }

  async fetch(req: Request): Promise<Response> {
    const t = parseCanonical(req.url);
    if (t?.role !== "d") return notFound();
    try {
      return await this.instance(t.tenant, t.id).app.fetch(req);
    } catch (e) {
      if ((e as { code?: string }).code === "NOT_FOUND") return notFound();
      return refusalResponse(e);
    }
  }
}

export default class DeviceEntry extends WorkerEntrypoint<DeviceEnv> {
  async fetch(req: Request): Promise<Response> {
    const probe = await egressProbe(req);
    if (probe) return probe;
    try {
      assertMockOnlyEnv(this.env);
    } catch (e) {
      return refusalResponse(e);
    }
    const t = parseCanonical(req.url);
    if (t?.role !== "d" || !isTenant(t.tenant) || !isInstanceId(t.id) || !hasDevice(t.id)) return notFound();
    return this.env.DEVICE_DO.get(this.env.DEVICE_DO.idFromName(doName(t.tenant, t.id))).fetch(req);
  }
}
