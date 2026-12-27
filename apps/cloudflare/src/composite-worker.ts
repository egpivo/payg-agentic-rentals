// payg-composite (Task 015 CF-3, design §2.1, D-4(b)): one script for the composite role, no public
// route (reachable only through the payg-router service binding), one `CompositeDO` per composite
// and tenant (DO name `<tenant>/<compositeId>`, canonical URL /t/<tenant>/p/<compositeId>).
//
// CompositeDO runs the unchanged composite provider (`wireCompositeProvider`: catalogue discovery,
// the stock RentalService with orchestration hooks, Orchestrator, QuoteBook, CompositeProtocol, the
// composition view, the manifest and the access gateway) on Durable Object SQLite: the customer-facing
// provider schema on one `DoSqlPort`, the orchestration store on a second port over the same storage
// with its own version table (`_schema_orchestration`, the only shared table name).
//
// - Components (D-5(a)): the rental protocol over HTTP through the ROUTER binding, wrapped in the
//   composite's own `tenantConfinedFetch` (design §2.4 item 4). A composite still cannot tell a
//   primitive from another composite (Composite A buys Composite B like any provider). A refused
//   URL fails before the router, which the composite sees as a transport failure (outcome unknown).
// - Settlement: the customer's payments are verified and settled through the FACILITATOR RPC (no
//   URL); the composite pays its components with its never-funded MOCK key, persisted sealed in the
//   DO (component-payer.ts). MOCK only.
// - Secrets (design §2.3): one Worker secret, COMPOSITE_SEAL_SECRET, shared by every tenant's
//   composites. The AES-256-GCM sealing key and the (unused over HTTP) introspection secret of one
//   instance are HKDF-derived from it with the DO name, so a sealed row of one instance does not
//   open in another. It is never a literal, never stored, never logged.
// - Catalogue discovery (design §2.1): never inside `blockConcurrencyWhile` and never a sleep loop.
//   One bounded attempt on the first request (concurrent requests share it); on failure the last
//   verified `catalog_snapshot` is used as on Node, otherwise the request gets a retryable 503
//   CATALOG_UNAVAILABLE and the next attempt is scheduled through the alarm.
// - Alarms (design §1.6, alarms.ts): the reconciler (customer payments, then every unfinished
//   composite: acquisition, obligations, releases, refunds) runs only while there is pending work;
//   idle deletion after IDLE_TTL_MS without pending work (D-11(a), D-13(a)).
//
// Test build only (compiled out of deployable bundles): `dumpTables()`, the alarm state, a reset
// (`ctx.abort()`) and a probe of the composite's own confined fetch (cross-tenant test).
import {
  DurableObject,
  type DurableObjectNamespace,
  type DurableObjectState,
  type Fetcher,
  type Stub,
  WorkerEntrypoint,
} from "cloudflare:workers";
import { Hono } from "hono";
import { type CompositeProvider, wireCompositeProvider } from "../../composite-provider/src/instance.ts";
import { newMockPayerKey } from "../../composite-provider/src/settlement.ts";
import { CompositeStore, initCompositeSchema } from "../../composite-provider/src/store.ts";
import { initProviderSchema } from "../../rental-server/src/db.ts";
import { wireProviderInstance } from "../../rental-server/src/provider-instance.ts";
import { systemClock } from "../../rental-server/src/util.ts";
import { AlarmScheduler, alarmConfig, providerPending } from "./alarms.ts";
import { WorkersMockComponentPayer } from "./component-payer.ts";
import { dumpTables } from "./debug.ts";
import { DoSqlPort } from "./do-sql-port.ts";
import { egressProbe } from "./egress-probe.ts";
import { assertMockOnlyEnv, installFetchGuard, refusalResponse } from "./fetch-guard.ts";
import { doName, type FetchFn, isInstanceId, isTenant, parseCanonical, TenantConfinementError, tenantConfinedFetch } from "./identity.ts";
import { claimName, INSTANCE_DDL, recordedName } from "./instance-name.ts";
import { workersLogger } from "./log.ts";
import { isInternalPath, notFound } from "./paths.ts";
import { type FacilitatorRpc, RpcChainClient, RpcFacilitatorClient } from "./rpc.ts";
import { compositeKeys } from "./secrets.ts";
import { compositeInstanceFor, instanceKind } from "./topology.ts";

installFetchGuard();

export interface CompositeEnv {
  COMPOSITE_DO: DurableObjectNamespace<CompositeDO>;
  ROUTER: Fetcher;
  FACILITATOR: Stub<FacilitatorRpc>;
  COMPOSITE_SEAL_SECRET: string;
  [k: string]: unknown;
}

const ORCHESTRATION_SCHEMA_TABLE = "_schema_orchestration";

class CatalogUnavailableError extends Error {
  readonly code = "CATALOG_UNAVAILABLE";
}

interface Wired {
  name: string;
  tenant: string;
  app: Hono;
  provider: CompositeProvider;
}

export class CompositeDO extends DurableObject<CompositeEnv> {
  private readonly db: DoSqlPort;
  private readonly orch: DoSqlPort;
  private readonly alarms: AlarmScheduler;
  private schemaReady = false;
  private store: { name: string; store: CompositeStore } | null = null;
  private wired: Wired | null = null;
  private wiring: Promise<Wired> | null = null;
  /** A discovery attempt failed and no snapshot could stand in: retry from the alarm. */
  private discoveryOutstanding = false;

  constructor(ctx: DurableObjectState, env: CompositeEnv) {
    super(ctx, env);
    this.db = new DoSqlPort(ctx.storage);
    this.orch = new DoSqlPort(ctx.storage, { schemaTable: ORCHESTRATION_SCHEMA_TABLE });
    this.alarms = new AlarmScheduler(ctx.storage, this.db, alarmConfig(env));
    void ctx.blockConcurrencyWhile(async () => this.ensureSchema());
  }

  /** Local work only (design §1.5, §2.1): both schemas and the DO's bookkeeping, no network. */
  private ensureSchema() {
    if (this.schemaReady) return;
    initProviderSchema(this.db);
    initCompositeSchema(this.orch);
    this.db.exec(INSTANCE_DDL);
    this.alarms.init();
    this.schemaReady = true;
  }

  /** Record (or check) the DO name and open the orchestration store. Local, no discovery. */
  private storeFor(tenant: string, id: string): CompositeStore {
    const name = doName(tenant, id);
    if (this.store) {
      if (this.store.name !== name) throw Object.assign(new Error("DO name mismatch"), { code: "DO_NAME_MISMATCH" });
      return this.store.store;
    }
    assertMockOnlyEnv(this.env);
    if (instanceKind(id) !== "composite") throw Object.assign(new Error("unknown composite"), { code: "NOT_FOUND" });
    const { sealKey } = compositeKeys(this.env.COMPOSITE_SEAL_SECRET, name);
    claimName(this.db, name);
    const store = new CompositeStore(this.orch, systemClock, { secretsKey: sealKey });
    this.store = { name, store };
    return store;
  }

  private confinedFetch(tenant: string): FetchFn {
    return tenantConfinedFetch(tenant, (input, init) => this.env.ROUTER.fetch(input, init));
  }

  /** One bounded discovery attempt (shared by concurrent callers). Throws CATALOG_UNAVAILABLE. */
  private instance(tenant: string, id: string): Promise<Wired> {
    const name = doName(tenant, id);
    if (this.wired) {
      if (this.wired.name !== name) return Promise.reject(Object.assign(new Error("DO name mismatch"), { code: "DO_NAME_MISMATCH" }));
      return Promise.resolve(this.wired);
    }
    this.wiring ??= this.wire(tenant, id).finally(() => {
      this.wiring = null;
    });
    return this.wiring;
  }

  private async wire(tenant: string, id: string): Promise<Wired> {
    const store = this.storeFor(tenant, id);
    const name = doName(tenant, id);
    const { introspectSecret } = compositeKeys(this.env.COMPOSITE_SEAL_SECRET, name);
    const cfg = compositeInstanceFor(tenant, id, introspectSecret);
    const log = workersLogger(`composite:${id}`);
    const deps = {
      facilitator: new RpcFacilitatorClient(this.env.FACILITATOR, tenant),
      chain: new RpcChainClient(this.env.FACILITATOR, tenant),
      clock: systemClock,
      log,
      fetchImpl: this.confinedFetch(tenant) as typeof fetch,
      payer: new WorkersMockComponentPayer(store.loadMockPayerKey(newMockPayerKey), () => this.env.FACILITATOR.params(tenant)),
    };
    let provider: CompositeProvider;
    try {
      provider = await wireCompositeProvider(cfg, deps, store, (settings, d) => wireProviderInstance(this.db, settings, d));
    } catch (e) {
      this.discoveryOutstanding = true;
      log.warn("composite.discovery_failed", { error: String((e as Error)?.message ?? e).slice(0, 200) });
      throw new CatalogUnavailableError("component catalogue not discovered yet; retry shortly");
    }
    this.discoveryOutstanding = false;
    const root = new Hono();
    root.route(`/t/${tenant}/p/${id}`, provider.app);
    root.notFound(() => notFound());
    this.wired = { name, tenant, app: root, provider };
    return this.wired;
  }

  /** Pending work (design §1.6): customer payments/holds, unfinished composites, a failed discovery. */
  private pending(): boolean {
    if (providerPending(this.db, systemClock())) return true;
    const name = recordedName(this.db);
    if (!name) return false;
    if (this.discoveryOutstanding) return true;
    try {
      return this.storeFor(name.tenant, name.id).unfinished().length > 0;
    } catch {
      return true; // cannot open the store (e.g. refused configuration): never treat as idle, never delete
    }
  }

  private async served<T>(fn: () => Promise<T>): Promise<T> {
    this.ensureSchema();
    this.alarms.touch();
    try {
      return await fn();
    } finally {
      await this.alarms.armAfterRequest(this.pending());
    }
  }

  async fetch(req: Request): Promise<Response> {
    const t = parseCanonical(req.url);
    if (t?.role !== "p" || isInternalPath(t.rest)) return notFound();
    try {
      return await this.served(async () => (await this.instance(t.tenant, t.id)).app.fetch(req));
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === "NOT_FOUND") return notFound();
      if (e instanceof CatalogUnavailableError)
        return Response.json({ error: e.code, message: e.message, retryable: true }, { status: 503, headers: { "Retry-After": "1" } });
      return refusalResponse(e);
    }
  }

  async alarm(): Promise<void> {
    this.ensureSchema();
    const name = recordedName(this.db);
    if (name && this.pending()) {
      try {
        const w = await this.instance(name.tenant, name.id);
        await w.provider.reconciler.runOnce();
      } catch (e) {
        workersLogger("composite").warn("reconcile.error", { error: String((e as Error)?.message ?? e).slice(0, 200) });
      }
    }
    const pending = this.pending();
    if (!pending && this.alarms.idleDue()) {
      await this.alarms.deleteSelf();
      this.wired = null;
      this.store = null;
      this.schemaReady = false;
      return;
    }
    await this.alarms.rearm(pending);
  }
}

function compositeStub(env: CompositeEnv, tenant: string, id: string) {
  if (!isTenant(tenant) || !isInstanceId(id) || instanceKind(id) !== "composite") throw new Error("NOT_FOUND: unknown composite instance");
  return env.COMPOSITE_DO.get(env.COMPOSITE_DO.idFromName(doName(tenant, id)));
}

export default class CompositeEntry extends WorkerEntrypoint<CompositeEnv> {
  async fetch(req: Request): Promise<Response> {
    const probe = await egressProbe(req);
    if (probe) return probe;
    try {
      assertMockOnlyEnv(this.env);
    } catch (e) {
      return refusalResponse(e);
    }
    const t = parseCanonical(req.url);
    if (t?.role !== "p" || instanceKind(t.id) !== "composite" || isInternalPath(t.rest)) return notFound();
    return compositeStub(this.env, t.tenant, t.id).fetch(req);
  }
}

if (__PAYG_TEST_BUILD__) {
  // Test build only (design §5.1): compiled out of every deployable bundle.
  Object.assign(CompositeDO.prototype, {
    dumpTables(this: CompositeDO) {
      return dumpTables((this as any).ctx.storage);
    },
    alarmState(this: CompositeDO) {
      (this as any).ensureSchema();
      return (this as any).alarms.state();
    },
    reset(this: CompositeDO) {
      (this as any).ctx.abort("test reset");
    },
    /** Cross-tenant test: what the composite's own confined fetch does with `url`. */
    async probeFetch(this: CompositeDO, url: string) {
      const name = recordedName((this as any).db);
      if (!name) return { error: "not wired" };
      try {
        const r = await (this as any).confinedFetch(name.tenant)(url);
        return { refused: false, status: r.status };
      } catch (e) {
        return { refused: e instanceof TenantConfinementError, code: (e as { code?: string }).code ?? null };
      }
    },
  });
  Object.assign(CompositeEntry.prototype, {
    testOp(this: CompositeEntry, tenant: string, id: string, op: string, arg?: unknown) {
      if (!["dumpTables", "alarmState", "reset", "probeFetch"].includes(op)) throw new Error("unknown test op");
      return (compositeStub((this as any).env, tenant, id) as any)[op](arg);
    },
  });
}
