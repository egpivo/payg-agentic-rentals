// Bundler for the Workers role scripts (Task 015, design §2.1): one ES module per role, built with
// esbuild exactly as the CF-0 spike did (platform node, `workerd` conditions, `cloudflare:*` and
// `node:*` external for workerd's nodejs_compat). Node-only tooling: never part of a Worker bundle.
//
// Bundle-time substitutions (outside apps/rental-mcp/src/payments/):
// - `node:sqlite` -> node-sqlite-unavailable.ts (Workers storage is DoSqlPort; see that file).
// - test builds only: `node:test` -> the caller's shim (the SqlPort contract runs inside workerd).
// `__PAYG_TEST_BUILD__` is false in a normal build, so test-only routes are compiled out.
import { mkdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";

const SRC = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SRC, "../../..");

/** The role scripts (D-4(b): one script per role; payg-composite added in CF-3). */
export const SCRIPTS = {
  "payg-router": join(SRC, "router-worker.ts"),
  "payg-provider": join(SRC, "provider-worker.ts"),
  "payg-composite": join(SRC, "composite-worker.ts"),
  "payg-device": join(SRC, "device-worker.ts"),
  "payg-mock-facilitator": join(SRC, "mock-facilitator-worker.ts"),
} as const;

export type ScriptName = keyof typeof SCRIPTS;

export interface BuiltScript {
  name: string;
  path: string;
  /** Repo-relative input files bundled into the script. */
  inputs: string[];
  /** Imports left to workerd (`cloudflare:*`, `node:*`). */
  externals: string[];
}

export interface BuildOptions {
  outDir: string;
  /** Compile the test-only routes (`__PAYG_TEST_BUILD__ = true`). Never for a deployable bundle. */
  testBuild?: boolean;
  /** Extra entries (test fixtures), name -> file. Built with the same settings. */
  extra?: Record<string, string>;
  /** Test builds only: replacement module for `node:test`. */
  nodeTestShim?: string;
}

function substitutions(opts: BuildOptions): Plugin {
  return {
    name: "payg-cf-substitutions",
    setup(b) {
      b.onResolve({ filter: /^node:sqlite$/ }, () => ({ path: join(SRC, "node-sqlite-unavailable.ts") }));
      if (opts.testBuild && opts.nodeTestShim) b.onResolve({ filter: /^node:test$/ }, () => ({ path: opts.nodeTestShim! }));
    },
  };
}

async function bundleOne(name: string, entry: string, opts: BuildOptions): Promise<BuiltScript> {
  const path = join(opts.outDir, `${name}.mjs`);
  const r = await build({
    entryPoints: [entry],
    outfile: path,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "es2023",
    conditions: ["workerd", "worker", "import"],
    external: ["cloudflare:*", "node:*"],
    define: { __PAYG_TEST_BUILD__: opts.testBuild ? "true" : "false" },
    // Constant folding + dead-branch removal, so `if (__PAYG_TEST_BUILD__) { ... }` test-only code is
    // dropped from normal builds (identifiers and whitespace are kept readable).
    minifySyntax: true,
    plugins: [substitutions(opts)],
    metafile: true,
    logLevel: "warning",
  });
  const inputs = Object.keys(r.metafile.inputs).map((i) => relative(REPO_ROOT, resolve(process.cwd(), i)));
  const externals = [
    ...new Set(Object.values(r.metafile.outputs).flatMap((o) => o.imports.filter((i) => i.external).map((i) => i.path))),
  ].sort();
  return { name, path, inputs, externals };
}

export async function buildWorkers(opts: BuildOptions): Promise<Record<string, BuiltScript>> {
  mkdirSync(opts.outDir, { recursive: true });
  const entries: Record<string, string> = { ...SCRIPTS, ...(opts.testBuild ? (opts.extra ?? {}) : {}) };
  const out: Record<string, BuiltScript> = {};
  for (const [name, entry] of Object.entries(entries)) out[name] = await bundleOne(name, entry, opts);
  return out;
}
