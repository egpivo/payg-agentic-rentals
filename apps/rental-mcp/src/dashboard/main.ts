// `npm run dashboard` (Task 011 Phase 1B): the local, read-only PAYG dashboard for ONE customer
// MCP home. Same environment as the customer MCP:
//   PAYG_PAYMENT_MODE=mock, or live (Task 014A, TestNet; same env and Gate E1 ack as the MCP — the
//   dashboard holds no signing key; it only reads the indexer for independent evidence),
//   PAYG_PROVIDER_URL (loopback),
//   PAYG_MCP_HOME (must already hold this MCP's secrets store; never created here),
//   PAYG_MCP_CAPABILITY / PAYG_DEVICE_URL as for the MCP (only used to describe the policy).
//   PAYG_DASHBOARD_PORT (default 8790; 0 = any free port), PAYG_DASHBOARD_HOST (only 127.0.0.1).
// Prints one line {"event":"dashboard.ready","url":...} on stderr when listening.
// Exit codes: 2 invalid configuration, 3 store missing/refused, 4 live mode not authorized, 1 fatal.
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { ConfigError, loadConfig } from "../config.ts";
import { Redactor, stderrLogger } from "../log.ts";
import { FilePolicySource, IndexerChainEvidence, PaymentJournal, registerJournalSecrets } from "../payments/index.ts";
import { HttpIndexerSearchClient } from "../payments/live/index.ts";
import { ProviderClient } from "../provider-client.ts";
import { RentalReader } from "../read-tools.ts";
import { RentalAgent } from "../reservations.ts";
import { installAllowListGuard, installLoopbackOnlyGuard } from "../runtime/network-guard.ts";
import { SecretsStore } from "../secrets-store.ts";
import { modeMarkerOf } from "../server.ts";
import { dashboardHandler } from "./server.ts";

const redactor = new Redactor();
const log = stderrLogger(redactor);

async function main() {
  let cfg: ReturnType<typeof loadConfig>;
  try {
    cfg = loadConfig();
  } catch (e) {
    const code = e instanceof ConfigError ? e.code : "CONFIG_INVALID";
    log.warn("config.invalid", { code, message: e instanceof ConfigError ? e.message : "invalid configuration" });
    process.exit(code === "LIVE_MODE_NOT_AUTHORIZED" ? 4 : 2);
  }
  const host = process.env.PAYG_DASHBOARD_HOST?.trim() || "127.0.0.1";
  if (host !== "127.0.0.1") {
    log.warn("config.invalid", { code: "DASHBOARD_HOST_NOT_LOOPBACK", message: "the dashboard binds to 127.0.0.1 only" });
    process.exit(2);
  }
  const portRaw = process.env.PAYG_DASHBOARD_PORT?.trim() || "8790";
  const port = Number(portRaw);
  if (!/^[0-9]{1,5}$/.test(portRaw) || port > 65535) {
    log.warn("config.invalid", { code: "DASHBOARD_PORT_INVALID", message: "PAYG_DASHBOARD_PORT must be 0–65535" });
    process.exit(2);
  }
  // Mock: no socket may leave loopback. Live: loopback + the TestNet indexer host only.
  const onRefused = (h: string) => log.warn("network.refused", { mode: cfg.paymentMode, host: h });
  if (cfg.live) installAllowListGuard([new URL(cfg.live.indexerUrl).hostname], onRefused);
  else installLoopbackOnlyGuard(onRefused);
  // The dashboard only reads: it never creates the store (or anything else) in the home.
  if (!existsSync(join(cfg.home, "secrets.json"))) {
    log.warn("store.missing", { message: "no secrets store in PAYG_MCP_HOME; start the customer MCP first" });
    process.exit(3);
  }
  const store = new SecretsStore(cfg.home, cfg.providerUrl, { onLoad: RentalAgent.registerAll(redactor) });
  try {
    await store.read(); // binding check (provider / agentRef); fails closed like the MCP
  } catch (e) {
    log.warn("secrets.refused", { code: (e as { code?: string }).code ?? "ERROR" });
    process.exit(3);
  }
  const reader = new RentalReader({
    provider: new ProviderClient(cfg.providerUrl, cfg.timeoutMs),
    store,
    journal: new PaymentJournal(cfg.home, cfg.providerUrl, { onLoad: registerJournalSecrets(redactor) }),
    policy: new FilePolicySource(cfg.home),
    mode: cfg.paymentMode,
    capability: cfg.capability,
    log,
    chainEvidence: cfg.live
      ? new IndexerChainEvidence(new HttpIndexerSearchClient({ indexerUrl: cfg.live.indexerUrl, timeoutMs: cfg.timeoutMs }))
      : undefined,
  });
  let bound = 0;
  const server = createServer(dashboardHandler({ reader, mode: modeMarkerOf(cfg.paymentMode), redactor, log, port: () => bound }));
  server.on("error", (e) => {
    log.warn("dashboard.listen_error", { code: (e as NodeJS.ErrnoException).code ?? "ERROR" });
    process.exit(1);
  });
  server.listen(port, host, () => {
    bound = (server.address() as AddressInfo).port;
    log.info("dashboard.ready", { url: `http://127.0.0.1:${bound}/`, mode: modeMarkerOf(cfg.paymentMode), provider: cfg.providerUrl });
  });
  const stop = () => {
    server.closeAllConnections();
    server.close(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main().catch((e) => {
  log.warn("dashboard.fatal", { error: (e as Error)?.name ?? "Error" });
  process.exit(1);
});
