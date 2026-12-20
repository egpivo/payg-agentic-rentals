// Composite Provider entry point (Task 007.3).
//   COMPOSITE_CONFIG=<file.json>   required (see config/composites/*.example.json)
//   FACILITATOR_URL, ALGOD_URL, INDEXER_URL   MUST be loopback URLs: settlement is MOCK only.
// The customer secret is read from the env var the config names. Discovery of the component
// providers is retried until they answer, then the server starts listening.
import { serve } from "@hono/node-server";
import { ALGORAND_TESTNET } from "@payg/rental-domain";
import { AlgorandChainClient, jsonLogger, systemClock } from "@payg/rental-server";
import { ALGORAND_TESTNET_GENESIS_HASH } from "@x402/avm";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { loadCompositeConfig } from "./config.ts";
import { createCompositeProvider } from "./instance.ts";

const env = process.env;
const log = jsonLogger();
if (!env.COMPOSITE_CONFIG) throw new Error("COMPOSITE_CONFIG=<file.json> is required");
const cfg = loadCompositeConfig(env.COMPOSITE_CONFIG, env);

const isLoopback = (u: string | undefined) => {
  if (!u) return false;
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(u).hostname);
  } catch {
    return false;
  }
};
// Mock settlement must never reach a live network (no live TestNet transactions are authorized).
for (const k of ["FACILITATOR_URL", "ALGOD_URL", "INDEXER_URL"] as const)
  if (!isLoopback(env[k])) throw new Error(`${k} must be a loopback URL: composite settlement is MOCK only (Task 007.3)`);

const facilitator = new HTTPFacilitatorClient({ url: env.FACILITATOR_URL!, timeoutMs: 30_000 });
const chain = new AlgorandChainClient(env.ALGOD_URL!, env.INDEXER_URL!, ALGORAND_TESTNET_GENESIS_HASH);

async function start() {
  for (let attempt = 1; ; attempt++) {
    try {
      return await createCompositeProvider(cfg, { facilitator, chain, clock: systemClock, log, algodUrl: env.ALGOD_URL });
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
serve({ fetch: provider.app.fetch, port: cfg.port }, () =>
  log.info("server.start", {
    providerId: cfg.providerId,
    kind: "composite",
    port: cfg.port,
    payTo: cfg.payTo,
    network: ALGORAND_TESTNET,
    resources: [...provider.catalog.keys()],
  }),
);
