// stdio entry point. Configuration via environment (see README "Agent-side MCP").
//
// Task 010.1 (Gate D1): PAYG_PAYMENT_MODE is required.
//   mock → loopback-only network guard, ephemeral in-memory signing key, full lifecycle tools
//          (activate_rental, operate_device, release_rental) when PAYG_MCP_CAPABILITY=reserve.
//   live → refused (LIVE_MODE_NOT_AUTHORIZED, exit 4) until Gate E1. No key file is ever opened here.
// Exit codes: 2 invalid configuration, 3 secrets refused, 4 live mode not authorized, 1 fatal.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig } from "./config.ts";
import { Redactor, stderrLogger } from "./log.ts";
import { FilePolicySource, PaymentJournal, registerJournalSecrets } from "./payments/index.ts";
import { ProviderClient } from "./provider-client.ts";
import { RentalReader } from "./read-tools.ts";
import { RentalAgent } from "./reservations.ts";
import { createMockPaymentRuntime } from "./runtime/mock-runtime.ts";
import { installLoopbackOnlyGuard } from "./runtime/network-guard.ts";
import { SecretsStore } from "./secrets-store.ts";
import { createMcpServer } from "./server.ts";

const redactor = new Redactor();
const log = stderrLogger(redactor);

const EXIT_CONFIG = 2;
const EXIT_SECRETS = 3;
const EXIT_LIVE_NOT_AUTHORIZED = 4;

async function main() {
  let cfg: ReturnType<typeof loadConfig>;
  try {
    cfg = loadConfig();
  } catch (e) {
    const code = e instanceof ConfigError ? e.code : "CONFIG_INVALID";
    log.warn("config.invalid", { code, message: e instanceof ConfigError ? e.message : "invalid configuration" });
    process.exit(code === "LIVE_MODE_NOT_AUTHORIZED" ? EXIT_LIVE_NOT_AUTHORIZED : EXIT_CONFIG);
  }
  // Mock mode: no socket of this process may leave loopback (installed before any I/O).
  installLoopbackOnlyGuard((host) => log.warn("network.refused", { mode: cfg.paymentMode, host }));

  const store = new SecretsStore(cfg.home, cfg.providerUrl, { onLoad: RentalAgent.registerAll(redactor) });
  const runtime = cfg.capability === "reserve" ? createMockPaymentRuntime(cfg, store, log, redactor) : null;
  const agentCfg = { ...cfg, payer: runtime?.payer ?? null };
  const agent = new RentalAgent(new ProviderClient(cfg.providerUrl, cfg.timeoutMs), store, agentCfg, log, redactor);
  // Provider binding is checked before any authenticated request or recovery: a mismatch is fatal.
  try {
    await agent.open();
    await runtime?.journal.read();
  } catch (e) {
    log.warn("secrets.refused", { code: (e as { code?: string }).code ?? "ERROR", message: (e as Error).message });
    process.exit(EXIT_SECRETS);
  }
  // Recovery runs before the server accepts calls, so a recovered result is ready for the next call.
  if (cfg.capability === "reserve" && cfg.recoverOnStart) {
    await agent.recoverPending();
    // Open payments (signed / submitted / unknown) are resolved with their ORIGINAL bytes or txId;
    // the coordinator never signs during recovery.
    const recovered = (await runtime?.coordinator.recoverAll()) ?? [];
    for (const r of recovered) log.info("payment.recovered", { paymentId: r.paymentId, state: r.state, txId: r.txId });
  }
  // Task 011 Phase 1A: read-only visibility (own home, own provider; GET only; never pays or signs).
  const reader = new RentalReader({
    provider: new ProviderClient(cfg.providerUrl, cfg.timeoutMs),
    store,
    journal: runtime?.journal ?? new PaymentJournal(cfg.home, cfg.providerUrl, { onLoad: registerJournalSecrets(redactor) }),
    policy: new FilePolicySource(cfg.home),
    mode: cfg.paymentMode,
    capability: cfg.capability,
    log,
  });
  const server = createMcpServer(agent, {
    reader,
    capability: cfg.capability,
    mode: cfg.paymentMode,
    log,
    redactor,
    lifecycle: runtime?.lifecycle,
  });
  log.info("mcp.started", {
    capability: cfg.capability,
    provider: cfg.providerUrl,
    paymentMode: cfg.paymentMode,
    network: "loopback-only",
    payer: runtime?.payer ?? null,
    lifecycleTools: runtime !== null,
  });
  await server.connect(new StdioServerTransport());
}

main().catch((e) => {
  log.warn("mcp.fatal", { error: (e as Error)?.name ?? "Error", code: (e as { code?: string })?.code ?? null });
  process.exit(1);
});
