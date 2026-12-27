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
// Alarms (CF-3, design §1.6): one multiplexed alarm per DO (alarms.ts). The reconciler runs from the
// alarm only while the provider has pending work (unexpired holds, settling/unknown payments,
// unverified confirmed payments, open renewals), every RECONCILE_INTERVAL_MS; every request records
// last_activity_at; an idle DO without pending work deletes its own storage after IDLE_TTL_MS
// (D-11(a), D-13(a)).
//
// Test build only (compiled out of deployable bundles): `dumpTables()` (design §5.1), the alarm
// state, a reset (`ctx.abort()`, crash/restart drills) and a "down" switch that makes the instance
// fail every call like a killed process (D2 drill C, component unavailable).
import { DurableObject, type DurableObjectNamespace, type DurableObjectState, type Stub, WorkerEntrypoint } from "cloudflare:workers";
import { Hono } from "hono";
import { initProviderSchema } from "../../rental-server/src/db.ts";
import { wireProviderInstance } from "../../rental-server/src/provider-instance.ts";
import { systemClock } from "../../rental-server/src/util.ts";
import { AlarmScheduler, alarmConfig, providerPending } from "./alarms.ts";
import { dumpTables } from "./debug.ts";
import { DoSqlPort } from "./do-sql-port.ts";
import { egressProbe } from "./egress-probe.ts";
import { assertMockOnlyEnv, installFetchGuard, refusalResponse } from "./fetch-guard.ts";
import { canonicalUrl, doName, isInstanceId, isTenant, parseCanonical } from "./identity.ts";
import { claimName, INSTANCE_DDL, recordedName } from "./instance-name.ts";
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

/** Test build only (referenced only from test-only code, so tree-shaken from normal builds). */
function faultTable(db: DoSqlPort): void {
  db.exec("CREATE TABLE IF NOT EXISTS payg_test_fault (id INTEGER PRIMARY KEY CHECK (id = 1), down INTEGER NOT NULL)");
}

/** Test build only: the "down" switch (a killed provider process in the Node drills). Always false otherwise. */
const testDown: (db: DoSqlPort) => boolean = __PAYG_TEST_BUILD__
  ? (db) => {
      faultTable(db);
      return Number(db.prepare("SELECT down FROM payg_test_fault WHERE id = 1").get()?.down ?? 0) === 1;
    }
  : () => false;

export class ProviderDO extends DurableObject<ProviderEnv> {
  private readonly db: DoSqlPort;
  private readonly alarms: AlarmScheduler;
  private schemaReady = false;
  private wired: { name: string; app: Hono; prefix: string; reconcile: () => Promise<unknown> } | null = null;

  constructor(ctx: DurableObjectState, env: ProviderEnv) {
    super(ctx, env);
    this.db = new DoSqlPort(ctx.storage);
    this.alarms = new AlarmScheduler(ctx.storage, this.db, alarmConfig(env));
    void ctx.blockConcurrencyWhile(async () => this.ensureSchema());
  }

  /** Local work only (design §1.5): migrations and the DO's own bookkeeping tables. */
  private ensureSchema() {
    if (this.schemaReady) return;
    initProviderSchema(this.db);
    this.db.exec(INSTANCE_DDL);
    this.alarms.init();
    this.schemaReady = true;
  }

  /** Run one request: record activity, fail like a dead process when switched down (test build). */
  private async served<T>(fn: () => Promise<T>): Promise<T> {
    this.ensureSchema();
    if (__PAYG_TEST_BUILD__ && testDown(this.db)) throw new Error("TEST_PROVIDER_DOWN: this provider instance is switched off by the test");
    this.alarms.touch();
    try {
      return await fn();
    } finally {
      await this.alarms.armAfterRequest(providerPending(this.db, systemClock()));
    }
  }

  async alarm(): Promise<void> {
    this.ensureSchema();
    if (__PAYG_TEST_BUILD__ && testDown(this.db)) {
      await this.alarms.rearm(true); // a dead process reconciles nothing and is not deleted
      return;
    }
    const nowSec = systemClock();
    const name = recordedName(this.db);
    if (name && providerPending(this.db, nowSec)) {
      try {
        await this.instance(name.tenant, name.id).reconcile();
      } catch (e) {
        workersLogger("provider").warn("reconcile.error", { error: String((e as Error)?.message ?? e).slice(0, 200) });
      }
    }
    const pending = providerPending(this.db, systemClock());
    if (!pending && this.alarms.idleDue()) {
      await this.alarms.deleteSelf();
      this.wired = null;
      this.schemaReady = false;
      return;
    }
    await this.alarms.rearm(pending);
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
    claimName(this.db, name);
    const { app, reconciler } = wireProviderInstance(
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
    this.wired = { name, app: root, prefix, reconcile: () => reconciler.runOnce() };
    return this.wired;
  }

  async fetch(req: Request): Promise<Response> {
    const t = parseCanonical(req.url);
    if (t?.role !== "p" || isInternalPath(t.rest)) return notFound();
    try {
      return await this.served(async () => this.instance(t.tenant, t.id).app.fetch(req));
    } catch (e) {
      if ((e as { code?: string }).code === "NOT_FOUND") return notFound();
      return refusalResponse(e);
    }
  }

  private internal(tenant: string, id: string, path: string, init?: RequestInit): Promise<InternalResult> {
    return this.served(async () => {
      const res = await this.instance(tenant, id).app.fetch(new Request(`${canonicalUrl(tenant, "p", id)}${path}`, init));
      return { status: res.status, body: await res.json() };
    });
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

if (__PAYG_TEST_BUILD__) {
  // Test build only (design §5.1): compiled out of every deployable bundle.
  Object.assign(ProviderDO.prototype, {
    dumpTables(this: ProviderDO) {
      return dumpTables((this as any).ctx.storage);
    },
    alarmState(this: ProviderDO) {
      (this as any).ensureSchema();
      return (this as any).alarms.state();
    },
    setDown(this: ProviderDO, down: boolean) {
      const db = (this as any).db as DoSqlPort;
      faultTable(db);
      db.prepare("INSERT INTO payg_test_fault (id, down) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET down = excluded.down").run(
        down ? 1 : 0,
      );
      return { down };
    },
    reset(this: ProviderDO) {
      (this as any).ctx.abort("test reset");
    },
  });
  Object.assign(ProviderInternal.prototype, {
    testOp(this: ProviderInternal, tenant: string, id: string, op: string, arg?: unknown) {
      if (!["dumpTables", "alarmState", "setDown", "reset"].includes(op)) throw new Error("unknown test op");
      return (providerStub((this as any).env, tenant, id) as any)[op](arg);
    },
  });
}
