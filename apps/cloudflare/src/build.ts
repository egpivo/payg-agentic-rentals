// Bundler for the Workers role scripts (Task 015, design §2.1): one ES module per role, built with
// esbuild exactly as the CF-0 spike did (platform node, `workerd` conditions, `cloudflare:*` and
// `node:*` external for workerd's nodejs_compat). Node-only tooling: never part of a Worker bundle.
//
// Bundle-time substitutions (outside apps/rental-mcp/src/payments/):
// - `node:sqlite` -> node-sqlite-unavailable.ts (Workers storage is DoSqlPort; see that file).
// - test builds only: `node:test` -> the caller's shim (the SqlPort contract runs inside workerd).
// `__PAYG_TEST_BUILD__` is false in a normal build, so test-only routes are compiled out.
import { copyFileSync, mkdirSync } from "node:fs";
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

/**
 * CF-4 (design §2.1, §3): the remote MCP. Kept out of SCRIPTS on purpose: the five role scripts carry
 * no payer-side payment module and no storage binding other than their DOs (CF-2/CF-3 scans), while
 * payg-mcp is the one script that holds the payment core (inside RenterDO), OAUTH_KV and a public
 * surface. payg-stub-idp is the LOCAL stand-in for the upstream IdP (never deployable).
 */
export const MCP_SCRIPTS = {
  "payg-mcp": join(SRC, "mcp", "mcp-worker.ts"),
  "payg-stub-idp": join(SRC, "mcp", "stub-idp-worker.ts"),
} as const;

/**
 * CF-5 (design §2.1): the dashboard. Its own script and build: it holds no DO, no payment module and
 * no storage binding; its only bindings are MCP (RPC to payg-mcp's DashboardApi entrypoint) and ASSETS.
 */
export const DASHBOARD_SCRIPTS = {
  "payg-dashboard": join(SRC, "dashboard", "dashboard-worker.ts"),
} as const;

/**
 * CF-6W (docs/operations/cf6w-workers-deploy.md): the ONE deployable Worker of the MOCK staging
 * environment. It composes the CF-2/CF-3 role entrypoints and DO classes into a single script with
 * self service bindings, plus a read-only, Access-gated front. No payg-mcp, no OAuth, no RenterDO and
 * no payer-side payment core.
 */
export const STAGING_SCRIPTS = {
  "payg-staging": join(SRC, "staging", "staging-worker.ts"),
} as const;

const RENTAL_MCP_SRC = resolve(SRC, "../../rental-mcp/src");
/** The Node dashboard's static files, served unchanged as Workers Static Assets (CF-5). */
export const DASHBOARD_PUBLIC_DIR = join(RENTAL_MCP_SRC, "dashboard", "public");
export const DASHBOARD_ASSET_FILES = ["index.html", "app.js", "present.js", "app.css"] as const;
/** Task 016: the product landing page, served only by payg-staging (at `/`). */
export const LANDING_DIR = join(REPO_ROOT, "apps", "cloudflare", "src", "staging", "landing");
export const LANDING_ASSET_FILES = ["landing.html", "landing.css", "pitch.html", "pitch.css", "pitch.js"] as const;
/** The pitch deck (PDF and slide images), served only by payg-staging (staging/pitch-assets.ts). */
export const PITCH_DIR = join(REPO_ROOT, "apps", "cloudflare", "src", "staging", "pitch");

import { PITCH_ASSET_FILES } from "./staging/pitch-assets.ts";

export { PITCH_ASSET_FILES };
/** The PAYG logo as favicon / touch icons, generated from the owner's logo; served only by payg-staging. */
export const ICONS_DIR = join(REPO_ROOT, "apps", "cloudflare", "src", "staging", "icons");
export const ICON_ASSET_FILES = [
  "favicon.ico",
  "favicon-16.png",
  "favicon-32.png",
  "apple-touch-icon.png",
  "icon-512.png",
  "og-image.png",
] as const;
export const STAGING_ASSET_FILES = [...DASHBOARD_ASSET_FILES, ...LANDING_ASSET_FILES, ...ICON_ASSET_FILES, ...PITCH_ASSET_FILES] as const;
export const DASHBOARD_ASSETS_DIRNAME = "payg-dashboard-assets";
/**
 * payg-mcp only (CF-4, outside apps/rental-mcp/src/payments/, which is bundled unchanged):
 * - protected-file.ts -> the RenterDO storage implementation (design §4.2; CF-0 D-8 recommendation);
 * - payments/index.ts -> the MOCK-only module list (CF-0 F-2: no keystore/unlock/live-evidence);
 * - payments/keystore.ts -> its public network identifiers only (provider-submitter.ts needs one).
 */
export const MCP_ALIASES: Record<string, string> = {
  [join(RENTAL_MCP_SRC, "protected-file.ts")]: join(SRC, "mcp", "do-protected-file.ts"),
  [join(RENTAL_MCP_SRC, "payments", "index.ts")]: join(SRC, "mcp", "payments-mock.ts"),
  [join(RENTAL_MCP_SRC, "payments", "keystore.ts")]: join(SRC, "mcp", "keystore-constants.ts"),
};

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
  /** Module path -> replacement (absolute paths), applied to relative imports (payg-mcp, CF-4). */
  aliases?: Record<string, string>;
}

function substitutions(opts: BuildOptions): Plugin {
  return {
    name: "payg-cf-substitutions",
    setup(b) {
      b.onResolve({ filter: /^node:sqlite$/ }, () => ({ path: join(SRC, "node-sqlite-unavailable.ts") }));
      if (opts.testBuild && opts.nodeTestShim) b.onResolve({ filter: /^node:test$/ }, () => ({ path: opts.nodeTestShim! }));
      const aliases = opts.aliases;
      if (aliases)
        b.onResolve({ filter: /^\.\.?\// }, (args) => {
          const target = aliases[resolve(args.resolveDir, args.path)];
          return target ? { path: target } : undefined;
        });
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

/** CF-4: build payg-mcp and the local stub IdP (plus test fixtures in a test build) with the MCP aliases. */
export async function buildMcpWorkers(opts: BuildOptions): Promise<Record<string, BuiltScript>> {
  mkdirSync(opts.outDir, { recursive: true });
  const entries: Record<string, string> = { ...MCP_SCRIPTS, ...(opts.testBuild ? (opts.extra ?? {}) : {}) };
  const out: Record<string, BuiltScript> = {};
  for (const [name, entry] of Object.entries(entries)) out[name] = await bundleOne(name, entry, { ...opts, aliases: MCP_ALIASES });
  return out;
}

/**
 * CF-5: build payg-dashboard (plus test fixtures in a test build) and copy the static files into
 * `<outDir>/payg-dashboard-assets/` (the Static Assets directory). Returns the scripts and that directory.
 */
export async function buildDashboardWorker(opts: BuildOptions): Promise<{ scripts: Record<string, BuiltScript>; assetsDir: string }> {
  mkdirSync(opts.outDir, { recursive: true });
  const assetsDir = join(opts.outDir, DASHBOARD_ASSETS_DIRNAME);
  mkdirSync(assetsDir, { recursive: true });
  for (const f of DASHBOARD_ASSET_FILES) copyFileSync(join(DASHBOARD_PUBLIC_DIR, f), join(assetsDir, f));
  const entries: Record<string, string> = { ...DASHBOARD_SCRIPTS, ...(opts.testBuild ? (opts.extra ?? {}) : {}) };
  const scripts: Record<string, BuiltScript> = {};
  for (const [name, entry] of Object.entries(entries)) scripts[name] = await bundleOne(name, entry, opts);
  return { scripts, assetsDir };
}

/**
 * CF-6W: build payg-staging and copy the dashboard's static files into `<outDir>/payg-dashboard-assets/`.
 * The bundle is `<outDir>/payg-staging.mjs`. A deployable build is never a test build.
 */
export async function buildStagingWorker(opts: BuildOptions): Promise<{ script: BuiltScript; assetsDir: string }> {
  mkdirSync(opts.outDir, { recursive: true });
  const assetsDir = join(opts.outDir, DASHBOARD_ASSETS_DIRNAME);
  mkdirSync(assetsDir, { recursive: true });
  for (const f of DASHBOARD_ASSET_FILES) copyFileSync(join(DASHBOARD_PUBLIC_DIR, f), join(assetsDir, f));
  for (const f of LANDING_ASSET_FILES) copyFileSync(join(LANDING_DIR, f), join(assetsDir, f));
  for (const f of ICON_ASSET_FILES) copyFileSync(join(ICONS_DIR, f), join(assetsDir, f));
  for (const f of PITCH_ASSET_FILES) copyFileSync(join(PITCH_DIR, f), join(assetsDir, f));
  const script = await bundleOne("payg-staging", STAGING_SCRIPTS["payg-staging"], opts);
  return { script, assetsDir };
}

export async function buildWorkers(opts: BuildOptions): Promise<Record<string, BuiltScript>> {
  mkdirSync(opts.outDir, { recursive: true });
  const entries: Record<string, string> = { ...SCRIPTS, ...(opts.testBuild ? (opts.extra ?? {}) : {}) };
  const out: Record<string, BuiltScript> = {};
  for (const [name, entry] of Object.entries(entries)) out[name] = await bundleOne(name, entry, opts);
  return out;
}
