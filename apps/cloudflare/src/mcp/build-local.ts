// Local build of payg-mcp and the stub IdP for `wrangler dev --local` (Task 015 CF-4). Node-only
// tooling: a normal (non-test) build with the MCP bundle-time substitutions, written to the git-ignored
// apps/cloudflare/dist/. Never deploys anything.
//   node --import tsx apps/cloudflare/src/mcp/build-local.ts
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMcpWorkers } from "../build.ts";
import { LOCAL_DIST_DIR } from "./mcp-wrangler.ts";

if (process.argv[1] && basename(process.argv[1]) === basename(fileURLToPath(import.meta.url))) {
  const built = await buildMcpWorkers({ outDir: LOCAL_DIST_DIR });
  for (const b of Object.values(built)) console.log(`${b.name}: ${b.path}`);
}
