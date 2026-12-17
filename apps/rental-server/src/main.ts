// Provider entry point. Configuration from environment variables (no secrets in the repo).
//   PROVIDER_ADDRESS      provider payTo address (TestNet, opted in to USDC)    required
//   INTROSPECT_SECRET     shared secret for device → server introspection         required
//   DB_PATH               SQLite file (default ./rental.sqlite)
//   PORT                  default 8402
//   FACILITATOR_URL       default https://facilitator.goplausible.xyz
//   ALGOD_URL / INDEXER_URL  default algonode TestNet
import { serve } from "@hono/node-server";
import { ALGORAND_TESTNET, USDC_TESTNET_ASA } from "@payg/rental-domain";
import { isValidAlgorandAddress } from "@x402/avm";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { createApp } from "./app.ts";
import { defaultCatalog } from "./catalog.ts";
import { AlgorandChainClient } from "./chain.ts";
import { openDb } from "./db.ts";
import { PaymentGateway } from "./payments.ts";
import { Reconciler } from "./reconciler.ts";
import { RentalService } from "./service.ts";
import { jsonLogger, systemClock } from "./util.ts";

const env = process.env;
const payTo = env.PROVIDER_ADDRESS ?? "";
const secret = env.INTROSPECT_SECRET ?? "";
if (!isValidAlgorandAddress(payTo)) throw new Error("PROVIDER_ADDRESS must be a valid Algorand address");
if (secret.length < 16) throw new Error("INTROSPECT_SECRET must be at least 16 characters");

const log = jsonLogger();
const db = openDb(env.DB_PATH ?? "./rental.sqlite");
const facilitator = new HTTPFacilitatorClient({
  url: env.FACILITATOR_URL ?? "https://facilitator.goplausible.xyz",
  timeoutMs: 30_000,
});
const gateway = new PaymentGateway(facilitator, {
  network: ALGORAND_TESTNET,
  asaId: USDC_TESTNET_ASA,
  payTo,
  maxTimeoutSeconds: 60,
});
const service = new RentalService(
  db,
  gateway,
  defaultCatalog(payTo),
  {
    settleSafetySec: 15,
    renewSafetySec: 45,
    quoteSec: 60,
    explorerTxUrl: (tx) => `https://lora.algokit.io/testnet/transaction/${tx}`,
  },
  systemClock,
  log,
);
const chain = new AlgorandChainClient(
  env.ALGOD_URL ?? "https://testnet-api.algonode.cloud",
  env.INDEXER_URL ?? "https://testnet-idx.algonode.cloud",
);
const reconciler = new Reconciler(db, service, chain, systemClock, log);
setInterval(() => void reconciler.runOnce().catch((e) => log.warn("reconcile.error", { error: String(e) })), 10_000);
void reconciler.runOnce();

const port = Number(env.PORT ?? 8402);
serve({ fetch: createApp({ service, introspectSecret: secret, log }).fetch, port }, () =>
  log.info("server.start", { port, payTo, network: ALGORAND_TESTNET }),
);
