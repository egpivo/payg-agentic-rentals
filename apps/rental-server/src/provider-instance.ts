// Wires one provider instance from its configuration. Used by main.ts (real facilitator/chain)
// and by tests (mocks). Every instance owns its DB handle, gateway, catalogue and secret.
import { ALGORAND_TESTNET, type Resource, USDC_TESTNET_ASA } from "@payg/rental-domain";
import type { FacilitatorClient } from "@x402/core/server";
import { createApp } from "./app.ts";
import type { ChainClient } from "./chain.ts";
import { openDb } from "./db.ts";
import { PaymentGateway } from "./payments.ts";
import { catalogOf, type ProviderInstance } from "./provider-config.ts";
import { Reconciler } from "./reconciler.ts";
import { RentalService, type ServiceHooks, type SettlementMode } from "./service.ts";
import { SettlementConfigError } from "./settlement-endpoints.ts";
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
  /** Orchestration hooks (Task 007.3 Composite Provider). */
  hooks?: ServiceHooks;
}

/** What wiring needs; a full ProviderInstance, or the legacy single-provider env settings. */
export type InstanceSettings = Pick<ProviderInstance, "payTo" | "dbPath" | "introspectSecret" | "timing"> & {
  /** Domain catalogue; defaults to catalogOf(cfg) for a config-file instance. */
  resources?: Resource[];
  catalog?: ProviderInstance["catalog"];
};

export function createProviderInstance(cfg: InstanceSettings, deps: InstanceDeps) {
  if (deps.settlementMode !== "mock")
    throw new SettlementConfigError(
      "LIVE_MODE_NOT_AUTHORIZED",
      `settlement mode ${JSON.stringify(deps.settlementMode)} is not authorized: only "mock" until Gate E1`,
    );
  const db = openDb(cfg.dbPath);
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
      explorerTxUrl: undefined,
      chainConfirm: deps.chainConfirm ?? { attempts: 5, delayMs: 1000 },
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
