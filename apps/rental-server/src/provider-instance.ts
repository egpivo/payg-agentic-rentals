// Wires one provider instance from its configuration. Used by main.ts (real facilitator/chain)
// and by tests (mocks). Every instance owns its DB handle, gateway, catalogue and secret.
import { ALGORAND_TESTNET, checkLiveAck, type Resource, USDC_TESTNET_ASA } from "@payg/rental-domain";
import type { FacilitatorClient } from "@x402/core/server";
import { createApp } from "./app.ts";
import type { ChainClient } from "./chain.ts";
import { type Db, openDb } from "./db.ts";
import { PaymentGateway } from "./payments.ts";
import { catalogOf, type ProviderInstance } from "./provider-config.ts";
import { Reconciler } from "./reconciler.ts";
import { RentalService, type ServiceHooks, type SettlementMode } from "./service.ts";
import { SettlementConfigError, TESTNET_EXPLORER_TX } from "./settlement-endpoints.ts";
import type { Clock, Logger } from "./util.ts";

export interface InstanceDeps {
  facilitator: FacilitatorClient;
  chain: ChainClient;
  clock: Clock;
  log: Logger;
  chainConfirm?: { attempts: number; delayMs: number };
  reconcileGraceSec?: number;
  /**
   * Task 011.0: required, never defaulted. Only "mock" is accepted until Gate E1; "testnet" and
   * "mainnet" are reserved and refused (LIVE_MODE_NOT_AUTHORIZED).
   */
  settlementMode: SettlementMode;
  /** Explorer link builder for chain evidence; never used in mock mode. */
  explorerTxUrl?: (txId: string) => string;
  /** Task 014A: the Gate E1 ack; required (and re-checked here) for settlementMode "testnet". */
  liveAck?: string;
  /** Orchestration hooks (Task 007.3 Composite Provider). */
  hooks?: ServiceHooks;
}

/** What wiring needs; a full ProviderInstance, or the legacy single-provider env settings. */
export type InstanceSettings = Pick<ProviderInstance, "payTo" | "dbPath" | "introspectSecret" | "timing"> & {
  /** Domain catalogue; defaults to catalogOf(cfg) for a config-file instance. */
  resources?: Resource[];
  catalog?: ProviderInstance["catalog"];
};

/** What wiring on an existing storage port needs (no DB path). */
export type InstanceWiring = Omit<InstanceSettings, "dbPath">;

/**
 * Refuse any settlement mode other than "mock", or "testnet" with a valid Gate E1 ack
 * (LIVE_MODE_NOT_AUTHORIZED). Returns true for the authorized TestNet case.
 */
function assertSettlementMode(deps: InstanceDeps): boolean {
  const testnet = deps.settlementMode === "testnet" && checkLiveAck(deps.liveAck).ok;
  if (deps.settlementMode !== "mock" && !testnet)
    throw new SettlementConfigError(
      "LIVE_MODE_NOT_AUTHORIZED",
      `settlement mode ${JSON.stringify(deps.settlementMode)} is not authorized: "mock", or "testnet" with the Gate E1 ack`,
    );
  return testnet;
}

export function createProviderInstance(cfg: InstanceSettings, deps: InstanceDeps) {
  assertSettlementMode(deps); // before the DB file is created, as before
  return wireProviderInstance(openDb(cfg.dbPath), cfg, deps);
}

/**
 * Wire a provider instance on an already opened storage port (Task 015 CF-2: the Workers
 * `ProviderDO` passes its Durable Object `SqlPort`). The caller has brought the schema up to date
 * (`openDb`/`initProviderSchema`). Same checks and wiring as `createProviderInstance`.
 */
export function wireProviderInstance(db: Db, cfg: InstanceWiring, deps: InstanceDeps) {
  const testnet = assertSettlementMode(deps);
  const gateway = new PaymentGateway(deps.facilitator, {
    network: ALGORAND_TESTNET,
    asaId: USDC_TESTNET_ASA,
    payTo: cfg.payTo,
    maxTimeoutSeconds: 60,
  });
  const service = new RentalService(
    db,
    gateway,
    cfg.resources ?? catalogOf({ payTo: cfg.payTo, catalog: cfg.catalog ?? [] }),
    {
      ...cfg.timing,
      settlementMode: deps.settlementMode,
      // No explorer link in mock mode: a mock txId has no page on any explorer.
      explorerTxUrl: testnet ? (deps.explorerTxUrl ?? TESTNET_EXPLORER_TX) : undefined,
      // TestNet: the indexer may trail the facilitator's confirmation by a few rounds (~18 s budget).
      chainConfirm: deps.chainConfirm ?? (testnet ? { attempts: 10, delayMs: 2000 } : { attempts: 5, delayMs: 1000 }),
    },
    deps.clock,
    deps.log,
    deps.chain,
    deps.hooks,
  );
  const reconciler =
    deps.reconcileGraceSec === undefined
      ? new Reconciler(db, service, deps.chain, deps.clock, deps.log)
      : new Reconciler(db, service, deps.chain, deps.clock, deps.log, deps.reconcileGraceSec);
  const app = createApp({ service, introspectSecret: cfg.introspectSecret, log: deps.log });
  return { cfg, db, service, reconciler, app };
}
