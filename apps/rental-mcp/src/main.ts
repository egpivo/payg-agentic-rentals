// stdio entry point. Configuration via environment (see README "Agent-side MCP").
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig } from "./config.ts";
import { Redactor, stderrLogger } from "./log.ts";
import { ProviderClient } from "./provider-client.ts";
import { RentalAgent } from "./reservations.ts";
import { SecretsStore } from "./secrets-store.ts";
import { createMcpServer } from "./server.ts";

const redactor = new Redactor();
const log = stderrLogger(redactor);

async function main() {
  let cfg: ReturnType<typeof loadConfig>;
  try {
    cfg = loadConfig();
  } catch (e) {
    log.warn("config.invalid", { message: e instanceof ConfigError ? e.message : "invalid configuration" });
    process.exit(2);
  }
  const store = new SecretsStore(cfg.home, cfg.providerUrl, { onLoad: RentalAgent.registerAll(redactor) });
  const agent = new RentalAgent(new ProviderClient(cfg.providerUrl, cfg.timeoutMs), store, cfg, log, redactor);
  // Provider binding is checked before any authenticated request or recovery: a mismatch is fatal.
  try {
    await agent.open();
  } catch (e) {
    log.warn("secrets.refused", { code: (e as { code?: string }).code ?? "ERROR", message: (e as Error).message });
    process.exit(3);
  }
  // Recovery runs before the server accepts calls, so a recovered result is ready for the next call.
  if (cfg.capability === "reserve" && cfg.recoverOnStart) await agent.recoverPending();
  const server = createMcpServer(agent, { capability: cfg.capability, log, redactor });
  await server.connect(new StdioServerTransport());
  log.info("mcp.started", { capability: cfg.capability, provider: cfg.providerUrl });
}

main().catch((e) => {
  log.warn("mcp.fatal", { error: (e as Error)?.name ?? "Error", code: (e as { code?: string })?.code ?? null });
  process.exit(1);
});
