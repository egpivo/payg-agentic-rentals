// Layout of the CF-6W MOCK staging deployment (docs/operations/cf6w-workers-deploy.md). Node-only
// tooling, never part of a Worker bundle. One table, STAGING_ROLE, is the single source of:
// - the deploy config `apps/cloudflare/wrangler/staging/wrangler.jsonc` (renderStagingWranglerJsonc;
//   a test checks that the committed file is exactly this output);
// - the Miniflare layout the smoke test runs (stagingWorkers);
// - what the preflight (staging/preflight.ts) accepts. Anything else in the deploy config is refused.
//
// | script       | DO classes                                                  | bindings |
// | payg-staging | ProviderDO, CompositeDO, DeviceDO, MockFacilitatorDO, DemoRenterDO | self service bindings to its own role entrypoints, ASSETS, MOCK vars, INTROSPECT_MASTER + COMPOSITE_SEAL_SECRET (secrets) |
//
// One script instead of the five role scripts of CF-2/CF-3 (D-4(b)): the role entrypoints are the
// same classes, re-exported under names, and every binding between roles is a service binding of the
// script to itself (`service = "payg-staging"`, `entrypoint = <role>`). That also removes the
// router <-> composite binding cycle, which a fresh account could not deploy script by script.
// Not included: payg-mcp (remote MCP, OAuth, RenterDO, payment core) and payg-stub-idp.
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { BuiltScript } from "../build.ts";
import { DASHBOARD_ASSETS_DIRNAME } from "../build.ts";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS } from "../miniflare-options.ts";

const SRC = dirname(fileURLToPath(import.meta.url));

/** Owner decisions for this deployment (task CF-6W). Changing any of these is an owner decision. */
export const STAGING = {
  name: "payg-staging",
  zone: "egpivo.dev",
  hostname: "payg.egpivo.dev",
  origin: "https://payg.egpivo.dev",
  /** Cloudflare Access allow-list (individual identities only, owner only at first: plan A-3). */
  accessAllowedEmails: ["egpivo@gmail.com"],
} as const;

/** The role entrypoints the script exports under these names (staging-worker.ts). */
export const STAGING_ENTRYPOINTS = [
  "Router",
  "ProviderEntry",
  "ProviderInternal",
  "CompositeEntry",
  "DeviceEntry",
  "MockFacilitator",
] as const;
export type StagingEntrypoint = (typeof STAGING_ENTRYPOINTS)[number];

export const STAGING_ROLE = {
  durableObjects: {
    PROVIDER_DO: "ProviderDO",
    COMPOSITE_DO: "CompositeDO",
    DEVICE_DO: "DeviceDO",
    FACILITATOR_DO: "MockFacilitatorDO",
    /** The MOCK demo renter (demo-seed.ts); active only with PAYG_DEMO_DATA=1. */
    DEMO_RENTER: "DemoRenterDO",
  } as Record<string, string>,
  /** binding -> own entrypoint (the CF-2/CF-3 binding names, unchanged). */
  selfBindings: {
    ROUTER: "Router",
    PROVIDER: "ProviderEntry",
    COMPOSITE: "CompositeEntry",
    DEVICE: "DeviceEntry",
    PROVIDER_INTERNAL: "ProviderInternal",
    FACILITATOR: "MockFacilitator",
  } as Record<string, StagingEntrypoint>,
  assets: { binding: "ASSETS", runWorkerFirst: true, htmlHandling: "none", notFoundHandling: "none" },
  /** Worker secrets, set by the owner with `wrangler secret put`; never a value in any file. */
  secrets: ["INTROSPECT_MASTER", "COMPOSITE_SEAL_SECRET"],
  /** The only vars. MOCK only; none of them is a secret, a URL to call or a key reference. */
  vars: {
    PAYG_DEPLOY_ENV: "staging",
    PAYG_PAYMENT_MODE: "mock",
    PUBLIC_ORIGIN: STAGING.origin,
    ACCESS_ALLOWED_EMAILS: STAGING.accessAllowedEmails.join(","),
    /** The MOCK demo renter (owner request after the first deploy): seeded lazily on the first dashboard read. */
    PAYG_DEMO_DATA: "1",
    /**
     * Task A: the public read-only demo view under /demo/ (sanitized snapshot of the demo renter). Inert
     * until the owner adds the Access Bypass application for payg.egpivo.dev/demo
     * (docs/operations/cf6w-public-demo.md); without it Access still answers every /demo/ request.
     */
    PAYG_PUBLIC_DEMO: "1",
  } as Record<string, string>,
} as const;

/**
 * DO migrations. v1 is what the first deploy (version aee2fba4) applied: never edit it. Each later
 * class gets its own tag, in order.
 */
export const STAGING_MIGRATIONS = [
  { tag: "v1", new_sqlite_classes: ["ProviderDO", "CompositeDO", "DeviceDO", "MockFacilitatorDO"] },
  { tag: "v2", new_sqlite_classes: ["DemoRenterDO"] },
];

export const STAGING_WRANGLER_DIR = join(SRC, "..", "..", "wrangler", "staging");
export const STAGING_WRANGLER_FILE = join(STAGING_WRANGLER_DIR, "wrangler.jsonc");
/** Where `npm run payg:cf-preflight` writes the bundle that `wrangler deploy` uploads (git-ignored). */
export const STAGING_DIST_DIR = join(SRC, "..", "..", "dist", "staging");

const rel = (p: string) => relative(STAGING_WRANGLER_DIR, p).split("\\").join("/");

/** The deploy config object (what wrangler reads). */
export function stagingWranglerConfig() {
  return {
    name: STAGING.name,
    main: rel(join(STAGING_DIST_DIR, `${STAGING.name}.mjs`)),
    no_bundle: true,
    compatibility_date: COMPATIBILITY_DATE,
    compatibility_flags: [...COMPATIBILITY_FLAGS],
    workers_dev: false,
    preview_urls: false,
    routes: [{ pattern: STAGING.hostname, custom_domain: true }],
    assets: {
      directory: rel(join(STAGING_DIST_DIR, DASHBOARD_ASSETS_DIRNAME)),
      binding: STAGING_ROLE.assets.binding,
      run_worker_first: STAGING_ROLE.assets.runWorkerFirst,
      html_handling: STAGING_ROLE.assets.htmlHandling,
      not_found_handling: STAGING_ROLE.assets.notFoundHandling,
    },
    durable_objects: {
      bindings: Object.entries(STAGING_ROLE.durableObjects).map(([name, class_name]) => ({ name, class_name })),
    },
    migrations: STAGING_MIGRATIONS,
    services: Object.entries(STAGING_ROLE.selfBindings).map(([binding, entrypoint]) => ({
      binding,
      service: STAGING.name,
      entrypoint,
    })),
    vars: STAGING_ROLE.vars,
    keep_vars: false,
    observability: { enabled: true },
  };
}

export function renderStagingWranglerJsonc(): string {
  const head = [
    "// Generated by apps/cloudflare/src/staging/staging-layout.ts. Do not edit by hand; regenerate with:",
    "//   node --import tsx apps/cloudflare/src/generate.ts --write",
    "// CF-6W: the MOCK-only staging Worker. Deployed only by the owner, after `npm run payg:cf-preflight`,",
    "// following docs/operations/cf6w-workers-deploy.md. No account_id and no secret value in this file.",
    `// Secrets (set by the owner with \`wrangler secret put\`, never here): ${STAGING_ROLE.secrets.join(", ")}`,
    "// No remote MCP, no OAuth, no KV/D1/R2, no live payments. The hostname is behind Cloudflare Access;",
    "// only /demo/* (PAYG_PUBLIC_DEMO, read-only MOCK snapshot) may get an Access Bypass: docs/operations/cf6w-public-demo.md.",
  ];
  return `${head.join("\n")}\n${JSON.stringify(stagingWranglerConfig(), null, 2)}\n`;
}

/** Parse the deploy config: full-line `//` comments only (anything else must be plain JSON). */
export function parseStagingJsonc(text: string): unknown {
  return JSON.parse(
    text
      .split("\n")
      .filter((l) => !/^\s*\/\//.test(l))
      .join("\n"),
  );
}

export interface StagingLayoutOptions {
  script: BuiltScript;
  assetsDir: string;
  /** Secret values for this run (tests: random); omit one to test the refusal. */
  secrets: Partial<Record<"INTROSPECT_MASTER" | "COMPOSITE_SEAL_SECRET", string>>;
  /** Extra or overriding env values (negative tests). */
  env?: Record<string, string>;
  outboundService: (req: Request) => Response | Promise<Response>;
}

/** The deploy config as a Miniflare worker (local only: no account, no route, in-memory storage). */
export function stagingWorkers(o: StagingLayoutOptions): Record<string, unknown>[] {
  return [
    {
      name: STAGING.name,
      modules: true,
      scriptPath: o.script.path,
      modulesRoot: dirname(o.script.path),
      compatibilityDate: COMPATIBILITY_DATE,
      compatibilityFlags: COMPATIBILITY_FLAGS,
      outboundService: o.outboundService,
      durableObjects: Object.fromEntries(
        Object.entries(STAGING_ROLE.durableObjects).map(([b, className]) => [b, { className, useSQLite: true }]),
      ),
      serviceBindings: Object.fromEntries(
        Object.entries(STAGING_ROLE.selfBindings).map(([b, entrypoint]) => [b, { name: STAGING.name, entrypoint }]),
      ),
      assets: {
        directory: o.assetsDir,
        binding: STAGING_ROLE.assets.binding,
        routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: STAGING_ROLE.assets.runWorkerFirst },
        assetConfig: { html_handling: STAGING_ROLE.assets.htmlHandling, not_found_handling: STAGING_ROLE.assets.notFoundHandling },
      },
      bindings: { ...STAGING_ROLE.vars, ...o.secrets, ...(o.env ?? {}) },
    },
  ];
}
