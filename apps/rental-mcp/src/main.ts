// stdio entry point. Configuration via environment (see README "Agent-side MCP").
//
// Task 010.1 (Gate D1): PAYG_PAYMENT_MODE is required.
//   mock → loopback-only network guard, ephemeral in-memory signing key, full lifecycle tools
//          (activate_rental, operate_device, release_rental) when PAYG_MCP_CAPABILITY=reserve.
//   live → Task 014A, Algorand TestNet only. Refused (LIVE_MODE_NOT_AUTHORIZED, exit 4) without the
//          Gate E1 ack. Network guard = loopback + the configured algod/indexer hosts only. The
//          keystore is unlocked from the operator's fd/FIFO channel BEFORE the server accepts calls;
//          the key is locked when the process exits. The payer account must be TestNet-ready
//          (opted in to USDC) or the process exits 5.
// Exit codes: 2 invalid configuration, 3 secrets/keystore refused, 4 live mode not authorized,
//             5 live account not ready / network identity failed, 1 fatal.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig } from "./config.ts";
import { Redactor, stderrLogger } from "./log.ts";
import { FilePolicySource, PaymentJournal, registerJournalSecrets, type UnlockedKey, unlockKeystore } from "./payments/index.ts";
import { ProviderClient } from "./provider-client.ts";
import { RentalReader } from "./read-tools.ts";
import { RentalAgent } from "./reservations.ts";
import { createLivePaymentRuntime, liveAllowedHosts, openUnlockChannel } from "./runtime/live-runtime.ts";
import { createMockPaymentRuntime } from "./runtime/mock-runtime.ts";
import { installAllowListGuard, installLoopbackOnlyGuard } from "./runtime/network-guard.ts";
import { SecretsStore } from "./secrets-store.ts";
import { createMcpServer } from "./server.ts";

const redactor = new Redactor();
const log = stderrLogger(redactor);

const EXIT_CONFIG = 2;
const EXIT_SECRETS = 3;
const EXIT_LIVE_NOT_AUTHORIZED = 4;
const EXIT_LIVE_NOT_READY = 5;

async function main() {
  let cfg: ReturnType<typeof loadConfig>;
  try {
    cfg = loadConfig();
  } catch (e) {
    const code = e instanceof ConfigError ? e.code : "CONFIG_INVALID";
    log.warn("config.invalid", { code, message: e instanceof ConfigError ? e.message : "invalid configuration" });
    process.exit(code === "LIVE_MODE_NOT_AUTHORIZED" ? EXIT_LIVE_NOT_AUTHORIZED : EXIT_CONFIG);
  }
  // Installed before any I/O. Mock: no socket may leave loopback. Live: loopback + algod/indexer only.
  const onRefused = (host: string) => log.warn("network.refused", { mode: cfg.paymentMode, host });
  if (cfg.live) installAllowListGuard(liveAllowedHosts(cfg.live), onRefused);
  else installLoopbackOnlyGuard(onRefused);

  const store = new SecretsStore(cfg.home, cfg.providerUrl, { onLoad: RentalAgent.registerAll(redactor) });
  let key: UnlockedKey | null = null;
  if (cfg.live) {
    try {
      key = await unlockKeystore(cfg.live.keystorePath, openUnlockChannel(cfg.live.unlock));
    } catch (e) {
      log.warn("keystore.refused", { code: (e as { code?: string }).code ?? "KEYSTORE_ERROR" });
      process.exit(EXIT_SECRETS);
    }
    const unlocked = key;
    process.on("exit", () => unlocked.lock());
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
      process.on(sig, () => {
        unlocked.lock();
        process.exit(0);
      });
  }
  let runtime: ReturnType<typeof createMockPaymentRuntime> | ReturnType<typeof createLivePaymentRuntime> | null = null;
  try {
    if (cfg.live && key) runtime = createLivePaymentRuntime(cfg, store, log, redactor, key);
    else if (cfg.capability === "reserve") runtime = createMockPaymentRuntime(cfg, store, log, redactor);
  } catch (e) {
    log.warn("runtime.refused", { code: (e as { code?: string }).code ?? "RUNTIME_INVALID" });
    process.exit(EXIT_SECRETS);
  }
  if (runtime && "readiness" in runtime) {
    // Fail closed: the node must be TestNet and the payer opted in to USDC before any call.
    try {
      await runtime.chainParams.verifyNetwork();
      const r = await runtime.readiness.check(runtime.payer, 0n);
      if (r.status !== "ready") {
        log.warn("live.not_ready", r.status === "not_ready" ? { reasons: r.reasons } : { reason: r.reason });
        process.exit(EXIT_LIVE_NOT_READY);
      }
      log.info("live.ready", { payer: runtime.payer, usdc: r.usdc.toString() });
    } catch (e) {
      log.warn("live.network_identity_failed", { code: (e as { code?: string }).code ?? "CHAIN_ERROR" });
      process.exit(EXIT_LIVE_NOT_READY);
    }
  }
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
    chainEvidence: runtime && "chainEvidence" in runtime ? runtime.chainEvidence : undefined,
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
    network: cfg.live ? "algorand-testnet" : "loopback-only",
    payer: runtime?.payer ?? null,
    lifecycleTools: runtime !== null,
  });
  await server.connect(new StdioServerTransport());
}

main().catch((e) => {
  log.warn("mcp.fatal", { error: (e as Error)?.name ?? "Error", code: (e as { code?: string })?.code ?? null });
  process.exit(1);
});
