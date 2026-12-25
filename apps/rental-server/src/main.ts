// Provider entry point. Configuration from environment variables (no secrets in the repo).
//   PROVIDER_ADDRESS      provider payTo address (TestNet, opted in to USDC)    required
//   INTROSPECT_SECRET     shared secret for device → server introspection         required
//   DB_PATH               SQLite file (default ./rental.sqlite)
//   PORT                  default 8402
//   FACILITATOR_URL       required, loopback (Task 010.1: no default; mock facilitator only)
//   ALGOD_URL / INDEXER_URL  required, loopback (no default)
//   RECONCILE_INTERVAL_MS reconciler interval (default 10000; Task 010.2, for local E2E runs)
//   BIND_HOST             listen address, default 127.0.0.1; non-loopback refused (BIND_HOST_NOT_LOOPBACK)
// PROVIDER_LIVE_SETTLEMENT=testnet (Task 014A) + PROVIDER_LIVE_ACK=<Gate E1 ack>: settle on Algorand
//   TestNet via the configured https facilitator/algod/indexer; the chain identity is verified at
//   startup (exit 5 on failure). Any other value is refused (LIVE_MODE_NOT_AUTHORIZED).
// A refused configuration prints one JSON line {"event":"config.refused","code":...} and exits 2.
// Provider-instance mode (Task 007.2): PROVIDER_CONFIG=<file.json> replaces PROVIDER_ADDRESS,
// INTROSPECT_SECRET (read from the env var the file names), DB_PATH, PORT and the catalogue.
// Without PROVIDER_CONFIG the single-provider demo (defaultCatalog) runs as before.
import { serve } from "@hono/node-server";
import { ALGORAND_TESTNET } from "@payg/rental-domain";
import { ALGORAND_TESTNET_GENESIS_HASH, isValidAlgorandAddress } from "@x402/avm";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { defaultCatalog } from "./catalog.ts";
import { AlgorandChainClient } from "./chain.ts";
import { loadProviderConfig } from "./provider-config.ts";
import { createProviderInstance, type InstanceSettings } from "./provider-instance.ts";
import {
  bindHost,
  providerSettlementEndpoints,
  reconcileIntervalMs,
  SettlementConfigError,
  type SettlementEndpoints,
  type TestnetSettlementEndpoints,
} from "./settlement-endpoints.ts";
import { jsonLogger, systemClock } from "./util.ts";

const env = process.env;
let endpoints: SettlementEndpoints | TestnetSettlementEndpoints;
let hostname: string;
let reconcileMs: number;
try {
  endpoints = providerSettlementEndpoints(env);
  hostname = bindHost(env);
  reconcileMs = reconcileIntervalMs(env, 10_000);
} catch (e) {
  const code = e instanceof SettlementConfigError ? e.code : "CONFIG_INVALID";
  process.stderr.write(
    `${JSON.stringify({ t: new Date().toISOString(), event: "config.refused", code, message: (e as Error).message })}\n`,
  );
  process.exit(2);
}
const instance = env.PROVIDER_CONFIG ? loadProviderConfig(env.PROVIDER_CONFIG, env) : null;
const settings: InstanceSettings = instance ?? {
  payTo: env.PROVIDER_ADDRESS ?? "",
  introspectSecret: env.INTROSPECT_SECRET ?? "",
  dbPath: env.DB_PATH ?? "./rental.sqlite",
  timing: { settleSafetySec: 15, renewSafetySec: 45, quoteSec: 60 },
};
if (!isValidAlgorandAddress(settings.payTo)) throw new Error("PROVIDER_ADDRESS must be a valid Algorand address");
if (settings.introspectSecret.length < 16) throw new Error("INTROSPECT_SECRET must be at least 16 characters");
if (!instance) settings.resources = defaultCatalog(settings.payTo);

const log = jsonLogger();
const facilitator = new HTTPFacilitatorClient({ url: endpoints.facilitatorUrl, timeoutMs: 30_000 });
// Pinned to TestNet by genesis hash; lookups from any other network fail closed.
const chain = new AlgorandChainClient(endpoints.algodUrl, endpoints.indexerUrl, ALGORAND_TESTNET_GENESIS_HASH);
const { app, reconciler } = createProviderInstance(settings, {
  facilitator,
  chain,
  clock: systemClock,
  log,
  settlementMode: endpoints.mode,
  liveAck: endpoints.mode === "testnet" ? endpoints.liveAck : undefined,
});
const identity = chain.verifyIdentity().then((id) => {
  if (id.ok) log.info("chain.identity_verified", { nodeRound: id.nodeRound, indexerRound: id.indexerRound });
  else log.warn("chain.identity_failed", { reason: id.reason });
  return id.ok;
});
// TestNet settlement never serves before the network identity is verified (fail closed, exit 5).
if (endpoints.mode === "testnet" && !(await identity)) process.exit(5);
setInterval(() => void reconciler.runOnce().catch((e) => log.warn("reconcile.error", { error: String(e) })), reconcileMs);
void reconciler.runOnce();

const port = instance?.port ?? Number(env.PORT ?? 8402);
serve({ fetch: app.fetch, port, hostname }, (info) =>
  log.info("server.start", {
    providerId: instance?.providerId ?? "default",
    port: info.port,
    address: info.address,
    payTo: settings.payTo,
    network: ALGORAND_TESTNET,
    settlement: endpoints.mode,
  }),
);
