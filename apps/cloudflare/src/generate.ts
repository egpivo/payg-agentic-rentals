// Generated files of apps/cloudflare (Task 015 CF-3). Node-only tooling, never part of a Worker
// bundle. Writes:
// - src/bundled-composites.json: the D2 composites with component URLs mapped to instance ids
//   (composite-refs.ts), from config/providers and config/composites;
// - wrangler/<script>.toml: local-dev wrangler files rendered from the Miniflare layout
//   (wrangler-config.ts).
// Tests compare the committed files with this output (cf3-units, cf3-wrangler-config).
//   node --import tsx apps/cloudflare/src/generate.ts --write
import { writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import eventProduction from "../../../config/composites/event-production.example.json" with { type: "json" };
import mediaCampaign from "../../../config/composites/media-campaign.example.json" with { type: "json" };
import { compositeRefs } from "./composite-refs.ts";
import { ROLES } from "./miniflare-options.ts";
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
}
