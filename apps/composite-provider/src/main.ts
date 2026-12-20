// Composite Provider entry point (Task 007.3).
//   COMPOSITE_CONFIG=<file.json>   required (see config/composites/*.example.json)
//   FACILITATOR_URL, ALGOD_URL, INDEXER_URL   MUST be loopback URLs: settlement is MOCK only.
// The customer secret is read from the env var the config names. Discovery of the component
// providers is retried until they answer, then the server starts listening.
import { serve } from "@hono/node-server";
import { ALGORAND_TESTNET } from "@payg/rental-domain";
import { AlgorandChainClient, bindHost, jsonLogger, SettlementConfigError, settlementEndpoints, systemClock } from "@payg/rental-server";
import { ALGORAND_TESTNET_GENESIS_HASH } from "@x402/avm";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { loadCompositeConfig } from "./config.ts";
import { createCompositeProvider } from "./instance.ts";

const env = process.env;
const log = jsonLogger();
if (!env.COMPOSITE_CONFIG) throw new Error("COMPOSITE_CONFIG=<file.json> is required");
const cfg = loadCompositeConfig(env.COMPOSITE_CONFIG, env);

// Mock settlement must never reach a live network (no live TestNet transactions are authorized).
// Task 010.1: same explicit, loopback-only endpoint rules as rental-server (no defaults; live refused).
let endpoints: ReturnType<typeof settlementEndpoints>;
let hostname: string;
try {
  endpoints = settlementEndpoints(env);
  hostname = bindHost(env);
} catch (e) {
  const code = e instanceof SettlementConfigError ? e.code : "CONFIG_INVALID";
  throw new Error(`${code}: ${(e as Error).message} (composite settlement is MOCK only)`);
}

const facilitator = new HTTPFacilitatorClient({ url: endpoints.facilitatorUrl, timeoutMs: 30_000 });
const chain = new AlgorandChainClient(endpoints.algodUrl, endpoints.indexerUrl, ALGORAND_TESTNET_GENESIS_HASH);

async function start() {
  for (let attempt = 1; ; attempt++) {
    try {
      return await createCompositeProvider(cfg, { facilitator, chain, clock: systemClock, log, algodUrl: endpoints.algodUrl });
    } catch (e) {
      if (attempt >= 30) throw e;
      log.warn("composite.discovery_retry", { attempt, error: (e as Error).message.slice(0, 200) });
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

const provider = await start();
setInterval(() => void provider.reconciler.runOnce().catch((e) => log.warn("reconcile.error", { error: String(e) })), 5_000);
void provider.reconciler.runOnce();
serve({ fetch: provider.app.fetch, port: cfg.port, hostname }, (info) =>
  log.info("server.start", {
    providerId: cfg.providerId,
    kind: "composite",
    port: info.port,
    address: info.address,
    payTo: cfg.payTo,
    network: ALGORAND_TESTNET,
    resources: [...provider.catalog.keys()],
  }),
);
