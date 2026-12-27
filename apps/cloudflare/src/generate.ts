// Generated files of apps/cloudflare (Task 015 CF-3). Node-only tooling, never part of a Worker
// bundle. Writes:
// - src/bundled-composites.json: the D2 composites with component URLs mapped to instance ids
//   (composite-refs.ts), from config/providers and config/composites;
// - wrangler/<script>.toml: local-dev wrangler files rendered from the Miniflare layout
//   (wrangler-config.ts);
// - wrangler/mcp/<script>.toml (CF-4): payg-mcp and the local stub IdP (mcp/mcp-wrangler.ts);
// - wrangler/dashboard/payg-dashboard.toml (CF-5): the dashboard (dashboard/dashboard-wrangler.ts).
// - wrangler/staging/wrangler.jsonc (CF-6W): the MOCK staging deploy config (staging/staging-layout.ts).
// Tests compare the committed files with this output (cf3-units, cf3-wrangler-config).
//   node --import tsx apps/cloudflare/src/generate.ts --write
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import eventProduction from "../../../config/composites/event-production.example.json" with { type: "json" };
import mediaCampaign from "../../../config/composites/media-campaign.example.json" with { type: "json" };
import { compositeRefs } from "./composite-refs.ts";
import {
  DASHBOARD_WRANGLER_DIR,
  DASHBOARD_WRANGLER_NAMES,
  dashboardWranglerFile,
  renderDashboardWranglerToml,
} from "./dashboard/dashboard-wrangler.ts";
import { MCP_WRANGLER_DIR, MCP_WRANGLER_NAMES, mcpWranglerFile, renderMcpWranglerToml } from "./mcp/mcp-wrangler.ts";
import { ROLES } from "./miniflare-options.ts";
import { renderStagingWranglerJsonc, STAGING_WRANGLER_DIR, STAGING_WRANGLER_FILE } from "./staging/staging-layout.ts";
import { PROVIDERS } from "./topology-providers.ts";
import { renderWranglerToml, wranglerFile } from "./wrangler-config.ts";

const SRC = dirname(fileURLToPath(import.meta.url));
export const BUNDLED_COMPOSITES_FILE = join(SRC, "bundled-composites.json");

/** The JSON text of bundled-composites.json as generated from the current configs. */
export function renderBundledComposites(): string {
  return `${JSON.stringify(compositeRefs([...PROVIDERS.values()], [eventProduction, mediaCampaign]), null, 2)}\n`;
}

if (process.argv[1] && basename(process.argv[1]) === basename(fileURLToPath(import.meta.url)) && process.argv.includes("--write")) {
  writeFileSync(BUNDLED_COMPOSITES_FILE, renderBundledComposites());
  for (const name of Object.keys(ROLES)) writeFileSync(wranglerFile(name), renderWranglerToml(name));
  // CF-4: the remote MCP and the local stub IdP (wrangler/mcp/).
  mkdirSync(MCP_WRANGLER_DIR, { recursive: true });
  for (const name of MCP_WRANGLER_NAMES) writeFileSync(mcpWranglerFile(name), renderMcpWranglerToml(name));
  // CF-5: the dashboard (wrangler/dashboard/).
  mkdirSync(DASHBOARD_WRANGLER_DIR, { recursive: true });
  for (const name of DASHBOARD_WRANGLER_NAMES) writeFileSync(dashboardWranglerFile(name), renderDashboardWranglerToml(name));
  // CF-6W: the MOCK staging deploy config (wrangler/staging/).
  mkdirSync(STAGING_WRANGLER_DIR, { recursive: true });
  writeFileSync(STAGING_WRANGLER_FILE, renderStagingWranglerJsonc());
}
