// Wires one Composite Provider instance (Task 007.3): discovery → catalogue → customer-facing
// RentalService (stock rental-server code, hooks only) → orchestrator → ordinary protocol app +
// manifest endpoint + access gateway. Used by main.ts and by tests.
import {
  createApp,
  createProviderInstance,
  type InstanceDeps,
  type InstanceWiring,
  type ServiceHooks,
  type wireProviderInstance,
} from "@payg/rental-server";
import { type CatalogEntry, discover, type Margins, selfProviderId } from "./catalog.ts";
import { type FetchLike, ProtocolClient } from "./client.ts";
import { BUDGET_HEADER, DEPTH_HEADER, readComposition, readLimits } from "./composition.ts";
import type { CompositeInstance } from "./config.ts";
import { type FaultHook, Orchestrator } from "./orchestrator.ts";
import { CompositeProtocol } from "./protocol.ts";
import { QuoteBook } from "./quotes.ts";
import { type ComponentPayer, ManualRefundSettlement, MockComponentPayer, newMockPayerKey, type RefundSettlement } from "./settlement.ts";
import { CompositeStore } from "./store.ts";

export interface CompositeDeps extends Omit<InstanceDeps, "hooks" | "settlementMode"> {
  fetchImpl?: FetchLike;
  /** Required unless `payer` is given: algod URL the MOCK payer uses for suggested params. */
  algodUrl?: string;
  payer?: ComponentPayer;
  refunds?: RefundSettlement;
  faults?: FaultHook;
}

/** The orchestration store lives next to the customer rental DB, in its own file. */
export const orchestrationDbPath = (dbPath: string) => `${dbPath}.orchestration`;

/** Opens the customer-facing provider instance (stock rental-server wiring) once the catalogue is known. */
export type OpenBaseInstance = (settings: InstanceWiring, deps: InstanceDeps) => ReturnType<typeof wireProviderInstance>;

export async function createCompositeProvider(cfg: CompositeInstance, deps: CompositeDeps) {
  const store = new CompositeStore(orchestrationDbPath(cfg.dbPath), deps.clock, { secretsKeyFile: cfg.secretsKeyFile });
  return wireCompositeProvider(cfg, deps, store, (settings, d) => createProviderInstance({ ...settings, dbPath: cfg.dbPath }, d));
}

/**
 * Wire a composite on an already opened orchestration store and a caller-supplied way to open the
 * customer-facing provider instance (Task 015 CF-3: the Workers `CompositeDO` passes its Durable
 * Object storage ports; `cfg.dbPath` and `cfg.secretsKeyFile` are not used here). One discovery attempt, then the last verified catalogue snapshot, exactly
 * as `createCompositeProvider`; a failed attempt throws (the caller decides when to retry).
 */
export async function wireCompositeProvider(
  cfg: CompositeInstance,
  deps: CompositeDeps,
  store: CompositeStore,
  openBase: OpenBaseInstance,
) {
  const margins: Margins = {
    settleSafetySec: cfg.timing.settleSafetySec,
    activationBudgetSec: cfg.composition.activationBudgetSec,
    skewSec: cfg.composition.skewSec,
  };
  const client = new ProtocolClient(`composite:${cfg.providerId}`.slice(0, 64), deps.fetchImpl);
  let catalog: Map<string, CatalogEntry>;
  try {
    catalog = await discover(cfg, client, margins, deps.clock());
    store.saveCatalog(
      [...catalog.values()].map((e) => ({ resourceId: e.resource.resourceId, manifestId: e.resource.manifestId, entry: e })),
    );
  } catch (e) {
    // A component provider is down at restart: resume from the last verified catalogue so that
    // pending obligations and reconciliation are not blocked. New reservations still go through
    // the component providers and are refused while one is unreachable.
    const snap = store.loadCatalog() as Map<string, CatalogEntry>;
    const complete = cfg.resources.every((r) => {
      const s = snap.get(r.resourceId);
      const same = (a: { role: string; providerUrl: string; resourceId: string; durationSec: number }[]) =>
        JSON.stringify(a.map((c) => [c.role, c.providerUrl, c.resourceId, c.durationSec]).sort());
      return (
        !!s &&
        (r.markup !== undefined || s.manifest.price === r.price) &&
        s.manifest.durationSec === r.durationSec &&
        s.manifest.providerId === selfProviderId(cfg) &&
        same(s.components) === same(r.components)
      );
    });
    if (!complete) {
      store.close();
      throw e;
    }
    deps.log.warn("composite.catalog_from_snapshot", { error: (e as Error).message.slice(0, 200) });
    catalog = new Map(cfg.resources.map((r) => [r.resourceId, snap.get(r.resourceId)!]));
  }
  let payer = deps.payer;
  if (!payer) {
    if (!deps.algodUrl) throw new Error("algodUrl is required for the mock component payer");
    payer = new MockComponentPayer(store.loadMockPayerKey(newMockPayerKey), deps.algodUrl);
  }
  const hooks: ServiceHooks = {};
  const base = openBase(
    {
      payTo: cfg.payTo,
      introspectSecret: cfg.introspectSecret,
      timing: cfg.timing,
      resources: [...catalog.values()].map((e) => e.resource),
    },
    // Task 011.0: the settlement mode comes from the composite config (literal "mock").
    { ...deps, hooks, settlementMode: cfg.settlement.mode },
  );
  const orchestrator = new Orchestrator({
    store,
    inner: base.service,
    client,
    payer,
    refunds: deps.refunds ?? new ManualRefundSettlement(),
    catalog,
    clock: deps.clock,
    log: deps.log,
    margins,
    obsWindowSec: cfg.composition.obsWindowSec,
    acquisitionDeadlineSec: cfg.composition.acquisitionDeadlineSec,
    quoteTtlSec: cfg.composition.quoteTtlSec,
    faults: deps.faults,
  });
  hooks.onActivationClaim = (rentalId, txId) => orchestrator.onActivationClaim(rentalId, txId);
  const quotes = new QuoteBook(cfg, client, margins, deps.clock, catalog, store, base.service);
  const protocol = new CompositeProtocol(base.service, orchestrator, store, catalog, quotes);

  const app = createApp({ service: protocol, introspectSecret: cfg.introspectSecret, log: deps.log });
  // Task 011 Phase 1A: read-only recursive view (renterKey-authorized; see composition.ts).
  app.get("/rentals/:rentalId/composition", async (c) => {
    const limits = readLimits(c.req.header(DEPTH_HEADER), c.req.header(BUDGET_HEADER));
    if (!limits) return c.json({ error: "BAD_REQUEST", message: "malformed composition headers" }, 400);
    const r = await readComposition(
      { protocol, store, catalog, client, clock: deps.clock, log: deps.log, providerId: selfProviderId(cfg) },
      c.req.param("rentalId"),
      c.req.header("X-Renter-Key"),
      limits,
    );
    return c.json(r.body as object, r.status as 200);
  });
  app.get("/resources/:resourceId/manifest", (c) => {
    const r = protocol.manifest(c.req.param("resourceId"));
    return c.json(r.body as object, r.status as 200);
  });
  // Access gateway: the same shape as a device endpoint, so a parent composite forwards here
  // exactly as it forwards to a primitive device.
  app.post("/device/:resourceId/operations", async (c) => {
    const m = /^Bearer (\S+)$/.exec(c.req.header("Authorization") ?? "");
    if (!m) return c.json({ error: "UNAUTHORIZED", message: "Bearer access token required" }, 401);
    let body: { operation?: unknown; op?: unknown } = {};
    try {
      body = await c.req.json();
    } catch {}
    const op = body.operation ?? body.op;
    if (typeof op !== "string") return c.json({ error: "UNSUPPORTED_OPERATION" }, 422);
    const intro = base.service.introspect(m[1], c.req.param("resourceId")).body as { active: boolean; rentalId?: string; reason?: string };
    if (!intro.active || !intro.rentalId)
      return c.json({ error: intro.reason === "wrong_resource" ? "WRONG_RESOURCE" : "RENTAL_NOT_ACTIVE" }, 403);
    const r = await orchestrator.forward(intro.rentalId, op);
    return c.json(r.body as object, r.status as 200);
  });

  const reconciler = {
    /** Customer payments first (stock reconciler), then every unfinished composite. */
    async runOnce() {
      await base.reconciler.runOnce();
      for (const id of store.unfinished()) {
        try {
          await orchestrator.reconcile(id);
        } catch (e) {
          deps.log.warn("composite.reconcile_error", { rentalId: id, error: (e as Error).message.slice(0, 200) });
        }
      }
    },
  };

  return {
    cfg,
    catalog,
    store,
    db: base.db,
    service: base.service,
    orchestrator,
    protocol,
    quotes,
    payer,
    app,
    reconciler,
    close() {
      store.close();
      base.db.close();
    },
  };
}

export type CompositeProvider = Awaited<ReturnType<typeof createCompositeProvider>>;
