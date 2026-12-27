// payg-provider (Task 015 CF-2, design §2.1, D-4(b)): one script for the provider role, no public
// route (reachable only through the payg-router service binding), one `ProviderDO` per provider
// instance and tenant (DO name `<tenant>/<providerId>`).
//
// ProviderDO runs the unchanged provider: `RentalService`, `Reconciler` wiring, `PaymentGateway`
// and the Hono `createApp` routes, on Durable Object SQLite through `DoSqlPort`. The schema is
// migrated in the constructor under `blockConcurrencyWhile` (local work only, design §1.5). The
// facilitator and the mock algod/indexer reads are RPC on the FACILITATOR binding (D-5(a)); there is
// no settlement URL. Settlement mode is fixed to "mock".
//
// Entrypoints:
// - default (fetch): the rental protocol over HTTP, forwarded by the router. `/internal/*` is 404.
// - `ProviderInternal` (RPC only, bound by payg-device as PROVIDER_INTERNAL): introspection and the
//   device status read. The introspection secret check stays as defence in depth (design §2.2).
//
// Alarms (reconciler scheduling, idle deletion) are CF-3 scope and are not armed here.
import { DurableObject, type DurableObjectNamespace, type DurableObjectState, type Stub, WorkerEntrypoint } from "cloudflare:workers";
import { Hono } from "hono";
import { initProviderSchema } from "../../rental-server/src/db.ts";
import { wireProviderInstance } from "../../rental-server/src/provider-instance.ts";
import { systemClock } from "../../rental-server/src/util.ts";
import { DoSqlPort } from "./do-sql-port.ts";
import { egressProbe } from "./egress-probe.ts";
import { assertMockOnlyEnv, installFetchGuard, refusalResponse } from "./fetch-guard.ts";
import { canonicalUrl, doName, isInstanceId, isTenant, parseCanonical } from "./identity.ts";
import { workersLogger } from "./log.ts";
import { isInternalPath, notFound } from "./paths.ts";
import { type FacilitatorRpc, RpcChainClient, RpcFacilitatorClient } from "./rpc.ts";
import { introspectSecretFor, requireMaster } from "./secrets.ts";
import { providerConfig } from "./topology.ts";

installFetchGuard();

export interface ProviderEnv {
  PROVIDER_DO: DurableObjectNamespace<ProviderDO>;
  FACILITATOR: Stub<FacilitatorRpc>;
  INTROSPECT_MASTER: string;
  [k: string]: unknown;
}

export interface InternalResult {
  status: number;
  body: unknown;
}

const INSTANCE_DDL = "CREATE TABLE IF NOT EXISTS payg_do_instance (name TEXT NOT NULL)";

export class ProviderDO extends DurableObject<ProviderEnv> {
  private readonly db: DoSqlPort;
  private wired: { name: string; app: Hono; prefix: string } | null = null;

  constructor(ctx: DurableObjectState, env: ProviderEnv) {
    super(ctx, env);
    this.db = new DoSqlPort(ctx.storage);
    void ctx.blockConcurrencyWhile(async () => {
      initProviderSchema(this.db);
      this.db.exec(INSTANCE_DDL);
    });
  }

  /**
   * Wire the provider for `<tenant>/<id>` on first use. The DO name is recorded in its own storage
   * and every later request must name the same instance (a routing bug cannot reuse another
   * instance's state).
   */
  private instance(tenant: string, id: string) {
    const name = doName(tenant, id);
    if (this.wired) {
      if (this.wired.name !== name) throw Object.assign(new Error("DO name mismatch"), { code: "DO_NAME_MISMATCH" });
      return this.wired;
    }
    assertMockOnlyEnv(this.env);
    const master = requireMaster(this.env.INTROSPECT_MASTER, "INTROSPECT_MASTER");
    const cfg = providerConfig(id);
    if (!cfg) throw Object.assign(new Error("unknown provider"), { code: "NOT_FOUND" });
    this.db.transaction(() => {
      const row = this.db.prepare("SELECT name FROM payg_do_instance").get();
      if (row && row.name !== name) throw Object.assign(new Error("DO name mismatch"), { code: "DO_NAME_MISMATCH" });
      if (!row) this.db.prepare("INSERT INTO payg_do_instance (name) VALUES (?)").run(name);
    });
    const { app } = wireProviderInstance(
      this.db,
      { payTo: cfg.payTo, introspectSecret: introspectSecretFor(master, tenant, id), timing: cfg.timing, catalog: cfg.catalog },
      {
        facilitator: new RpcFacilitatorClient(this.env.FACILITATOR, tenant),
        chain: new RpcChainClient(this.env.FACILITATOR, tenant),
        clock: systemClock,
        log: workersLogger(`provider:${id}`),
        settlementMode: "mock",
      },
    );
    const prefix = `/t/${tenant}/p/${id}`;
    const root = new Hono();
    root.route(prefix, app);
    root.notFound(() => notFound());
    this.wired = { name, app: root, prefix };
    return this.wired;
  }

  async fetch(req: Request): Promise<Response> {
    const t = parseCanonical(req.url);
    if (t?.role !== "p" || isInternalPath(t.rest)) return notFound();
    try {
      return await this.instance(t.tenant, t.id).app.fetch(req);
    } catch (e) {
      if ((e as { code?: string }).code === "NOT_FOUND") return notFound();
      return refusalResponse(e);
    }
  }

  private async internal(tenant: string, id: string, path: string, init?: RequestInit): Promise<InternalResult> {
    const res = await this.instance(tenant, id).app.fetch(new Request(`${canonicalUrl(tenant, "p", id)}${path}`, init));
    return { status: res.status, body: await res.json() };
  }

  /** RPC: token introspection (POST /internal/introspect of the unchanged app, secret checked there). */
  introspect(tenant: string, id: string, secret: string, token: unknown, resourceId: unknown): Promise<InternalResult> {
    return this.internal(tenant, id, "/internal/introspect", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Introspect-Secret": String(secret ?? "") },
      body: JSON.stringify({ token, resourceId }),
    });
  }

  /** RPC: the device status read (GET /resources/:resourceId). */
  resource(tenant: string, id: string, resourceId: string): Promise<InternalResult> {
    return this.internal(tenant, id, `/resources/${encodeURIComponent(resourceId)}`);
  }
}

function providerStub(env: ProviderEnv, tenant: string, id: string) {
  if (!isTenant(tenant) || !isInstanceId(id) || !providerConfig(id)) throw new Error("NOT_FOUND: unknown provider instance");
  return env.PROVIDER_DO.get(env.PROVIDER_DO.idFromName(doName(tenant, id)));
}

/** RPC-only entrypoint for payg-device (PROVIDER_INTERNAL). Not reachable over HTTP. */
export class ProviderInternal extends WorkerEntrypoint<ProviderEnv> {
  introspect(tenant: string, id: string, secret: string, token: unknown, resourceId: unknown): Promise<InternalResult> {
    assertMockOnlyEnv(this.env);
    return providerStub(this.env, tenant, id).introspect(tenant, id, secret, token, resourceId);
  }

  resource(tenant: string, id: string, resourceId: string): Promise<InternalResult> {
    assertMockOnlyEnv(this.env);
    return providerStub(this.env, tenant, id).resource(tenant, id, resourceId);
  }
}

export default class ProviderEntry extends WorkerEntrypoint<ProviderEnv> {
  async fetch(req: Request): Promise<Response> {
    const probe = await egressProbe(req);
    if (probe) return probe;
    try {
      assertMockOnlyEnv(this.env);
    } catch (e) {
      return refusalResponse(e);
    }
    const t = parseCanonical(req.url);
    if (t?.role !== "p" || !providerConfig(t.id) || isInternalPath(t.rest)) return notFound();
    return providerStub(this.env, t.tenant, t.id).fetch(req);
  }
}
