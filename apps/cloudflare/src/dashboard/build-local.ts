// Local build of payg-dashboard for `wrangler dev --local` (Task 015 CF-5). Node-only tooling: a normal
// (non-test) build plus the Static Assets copy, written to the git-ignored apps/cloudflare/dist/. Never
// deploys anything.
//   node --import tsx apps/cloudflare/src/dashboard/build-local.ts
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDashboardWorker } from "../build.ts";
import { LOCAL_DIST_DIR } from "../mcp/mcp-wrangler.ts";

if (process.argv[1] && basename(process.argv[1]) === basename(fileURLToPath(import.meta.url))) {
  const built = await buildDashboardWorker({ outDir: LOCAL_DIST_DIR });
  for (const b of Object.values(built.scripts)) console.log(`${b.name}: ${b.path}`);
  console.log(`assets: ${built.assetsDir}`);
}
