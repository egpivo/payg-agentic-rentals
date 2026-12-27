// `npm run payg:cf-preflight` (Task 015 CF-6W): the MOCK preflight of the Workers staging deploy.
// Exit 0 = every check passed and the deployable bundle is in apps/cloudflare/dist/staging/;
// exit 3 = refused for safety (see "refusals"; do not deploy); exit 1 = the check itself failed.
// Never runs wrangler, never touches the network or the Cloudflare account, never reads a secret.
//   npm run payg:cf-preflight [-- --config <path>]
import { cfPreflight } from "./preflight.ts";

const i = process.argv.indexOf("--config");
const configPath = i > 0 ? process.argv[i + 1] : undefined;
try {
  const r = await cfPreflight({ configPath });
  console.log(JSON.stringify({ event: "payg.cf-preflight", ...r }));
  process.exit(r.ok ? 0 : 3);
} catch (e) {
  console.log(JSON.stringify({ event: "payg.cf-preflight", ok: false, error: String((e as Error)?.message ?? e).slice(0, 300) }));
  process.exit(1);
}
