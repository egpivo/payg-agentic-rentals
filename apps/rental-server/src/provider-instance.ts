// Wires one provider instance from its configuration. Used by main.ts (real facilitator/chain)
// and by tests (mocks). Every instance owns its DB handle, gateway, catalogue and secret.
import { ALGORAND_TESTNET, USDC_TESTNET_ASA } from "@payg/rental-domain";
import type { FacilitatorClient } from "@x402/core/server";
import { createApp } from "./app.ts";
import type { ChainClient } from "./chain.ts";
import { openDb } from "./db.ts";
import { PaymentGateway } from "./payments.ts";
import { catalogOf, type ProviderInstance } from "./provider-config.ts";
import { Reconciler } from "./reconciler.ts";
import { RentalService } from "./service.ts";
import type { Clock, Logger } from "./util.ts";

export interface InstanceDeps {
  facilitator: FacilitatorClient;
  chain: ChainClient;
  clock: Clock;
  log: Logger;
  chainConfirm?: { attempts: number; delayMs: number };
  reconcileGraceSec?: number;
}

export function createProviderInstance(cfg: ProviderInstance, deps: InstanceDeps) {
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
    catalogOf(cfg),
    {
      ...cfg.timing,
      explorerTxUrl: (tx) => `https://lora.algokit.io/testnet/transaction/${tx}`,
      chainConfirm: deps.chainConfirm ?? { attempts: 5, delayMs: 1000 },
    },
    deps.clock,
    deps.log,
    deps.chain,
  );
  const reconciler =
    deps.reconcileGraceSec === undefined
      ? new Reconciler(db, service, deps.chain, deps.clock, deps.log)
      : new Reconciler(db, service, deps.chain, deps.clock, deps.log, deps.reconcileGraceSec);
  const app = createApp({ service, introspectSecret: cfg.introspectSecret, log: deps.log });
  return { cfg, db, service, reconciler, app };
}
