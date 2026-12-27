// The D2 composites of the bundled topology, without URLs (Task 015 CF-3, design §2.4 item 2:
// bundled configs carry provider ids, not URLs). `bundled-composites.json` is generated from the
// Node example configs (config/composites/*.example.json) by `composite-refs.ts` and committed; a
// test checks that it is exactly what the generator produces now. Workers bundles (esbuild or
// wrangler) therefore never contain the Node configs' loopback URLs.
//   node --import tsx apps/cloudflare/src/generate.ts --write   # regenerate
import generated from "./bundled-composites.json" with { type: "json" };
import type { CompositeRef } from "./composite-refs.ts";

export const BUNDLED_COMPOSITES: readonly CompositeRef[] = generated as unknown as CompositeRef[];
