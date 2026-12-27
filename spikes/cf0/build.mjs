// CF-0 spike bundler. Variant "do": protected-file.ts -> DO-backed shim. Variant "fs": unchanged
// protected-file.ts (workerd's virtual node:fs). Both: node:sqlite -> DO SQL adapter.
// All shims live in spikes/cf0/src; nothing under apps/ is modified.
import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const PROTECTED = resolve(here, "../../apps/rental-mcp/src/protected-file.ts");

export async function bundle(variant) {
  const shims = {
    name: "cf0-shims",
    setup(b) {
      b.onResolve({ filter: /^node:sqlite$/ }, () => ({ path: resolve(here, "src/do-sqlite-adapter.ts") }));
      if (variant === "do")
        b.onResolve({ filter: /protected-file\.ts$/ }, (a) =>
          resolve(a.resolveDir, a.path) === PROTECTED ? { path: resolve(here, "src/do-protected-file.ts") } : undefined,
        );
    },
  };
  const outfile = resolve(here, `dist/worker-${variant}.js`);
  const r = await build({
    entryPoints: [resolve(here, "src/worker.ts")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "es2023",
    conditions: ["workerd", "worker", "import"],
    external: ["cloudflare:*", "node:*"],
    define: { __VARIANT__: JSON.stringify(variant) },
    plugins: [shims],
    metafile: true,
    logLevel: "warning",
  });
  const inputs = Object.keys(r.metafile.inputs);
  const nodeImports = [...new Set(Object.values(r.metafile.outputs).flatMap((o) => o.imports.filter((i) => i.external).map((i) => i.path)))].sort();
  return { outfile, inputs: inputs.length, externalImports: nodeImports, paymentsFiles: inputs.filter((i) => i.includes("rental-mcp/src/payments/")) };
}
