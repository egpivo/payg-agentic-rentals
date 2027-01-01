// Task 015 CF-6W: the MOCK preflight for the Workers staging deploy (`npm run payg:cf-preflight`,
// docs/operations/cf6w-workers-deploy.md §3). Node-only tooling, never part of a Worker bundle. It never
// talks to Cloudflare: no wrangler, no network, no account, no secret read.
//
// It (1) inspects the deploy config apps/cloudflare/wrangler/staging/wrangler.jsonc, (2) inspects the
// environment of the shell that will run `wrangler deploy` and the git-ignored .dev.vars next to the
// config, (3) builds the exact bundle `wrangler deploy` uploads (dist/staging/, non-test build) and
// scans it, and refuses (exit 3, typed codes, fail closed) if any live signer, settlement, network or
// payment capability, remote MCP / OAuth, public surface beyond the one Access-protected hostname, or
// unreviewed setting is configured:
//
//   CF6W_CONFIG_INVALID          the config is missing or not JSON (full-line // comments only)
//   CF6W_LIVE_SETTING            PAYG_PAYMENT_MODE not mock, PAYG_DEPLOY_ENV not staging, a live/TestNet
//                                variable, a Gate E1 ack, or a real network name/endpoint anywhere
//   CF6W_SETTLEMENT_CONFIGURED   a settlement/chain URL variable, or any URL other than PUBLIC_ORIGIN
//   CF6W_SIGNER_CONFIGURED       signing material or chain credentials (variable names), in config or env
//   CF6W_SECRET_IN_CONFIG        a secret (by name) given a value in the config
//   CF6W_REMOTE_MCP              remote MCP / OAuth pieces: RenterDO, McpSessionDO, OAUTH_KV, MCP_ORIGIN, ...
//   CF6W_NETWORK_CAPABILITY      a binding to anything outside this script (other services, KV, D1, R2,
//                                queues, AI, browser, sockets, mTLS, email, dispatch, tail, unsafe, ...)
//   CF6W_PUBLIC_SURFACE          workers.dev or preview URLs on, or any route but the one custom domain
//   CF6W_UNREVIEWED_SETTING      any other key or value that differs from the reviewed layout
//   CF6W_PAYMENT_CORE_IN_BUNDLE  the bundle carries the payer-side payment core, payg-mcp or OAuth
//   CF6W_TEST_CODE_IN_BUNDLE     the bundle carries test-only debug code
//   CF6W_BUNDLE_INVALID          the bundle does not define exactly the reviewed DO classes and entrypoints
//   CF6W_DEMO_DATA_NOT_MOCK      the MOCK demo renter (PAYG_DEMO_DATA) is set outside MOCK staging, or to
//                                a value other than 1 / 0
//
// No value is ever put into a report: details name keys, files and patterns only.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { buildStagingWorker, REPO_ROOT, STAGING_ASSET_FILES } from "../build.ts";
import { PITCH_SLIDE_COUNT } from "./pitch-assets.ts";
import {
  parseStagingJsonc,
  STAGING,
  STAGING_DIST_DIR,
  STAGING_ENTRYPOINTS,
  STAGING_ROLE,
  STAGING_WRANGLER_DIR,
  STAGING_WRANGLER_FILE,
  stagingWranglerConfig,
} from "./staging-layout.ts";

export type CfRefusalCode =
  | "CF6W_CONFIG_INVALID"
  | "CF6W_LIVE_SETTING"
  | "CF6W_SETTLEMENT_CONFIGURED"
  | "CF6W_SIGNER_CONFIGURED"
  | "CF6W_SECRET_IN_CONFIG"
  | "CF6W_REMOTE_MCP"
  | "CF6W_NETWORK_CAPABILITY"
  | "CF6W_PUBLIC_SURFACE"
  | "CF6W_UNREVIEWED_SETTING"
  | "CF6W_PAYMENT_CORE_IN_BUNDLE"
  | "CF6W_TEST_CODE_IN_BUNDLE"
  | "CF6W_BUNDLE_INVALID"
  | "CF6W_DEMO_DATA_NOT_MOCK";

export interface CfRefusal {
  code: CfRefusalCode;
  detail: string;
}

export interface CfPreflightReport {
  ok: boolean;
  mode: "MOCK";
  worker: string;
  hostname: string;
  config: string;
  refusals: CfRefusal[];
  bundle?: { path: string; sha256: string; bytes: number; inputs: number };
}

/** Variables that select or unlock a live capability (same list as the CF-6a preflight, plus the Workers ones). */
const LIVE_VARS = [
  "PAYG_LIVE_ACK",
  "PROVIDER_LIVE_SETTLEMENT",
  "PROVIDER_LIVE_ACK",
  "PAYG_KEYSTORE",
  "PAYG_KEYSTORE_PATH",
  "PAYG_UNLOCK_FD",
  "PAYG_UNLOCK_FIFO",
  "PAYG_PAYER_ADDRESS",
];
const SETTLEMENT_VARS = [
  "FACILITATOR_URL",
  "ALGOD_URL",
  "INDEXER_URL",
  "PAYG_ALGOD_URL",
  "PAYG_INDEXER_URL",
  "PAYG_FACILITATOR_URL",
  "PAYG_PROVIDER_URL",
  "PAYG_DEVICE_URL",
];
const SIGNER_VAR = /MNEMONIC|SEED|PRIVATE_?KEY|SECRET_?KEY|SIGNER|KMD|ALGOD_TOKEN|INDEXER_TOKEN|WALLET|PASSPHRASE|KEYSTORE/i;
const SECRET_NAME = /SECRET|PASSWORD|TOKEN|API_?KEY|CREDENTIAL/i;
const LIVE_ENDPOINT = /algonode|nodely|purestake|algoexplorer|lora\.algokit|allo\.info|mainnet|testnet|betanet|gate-e1:/i;
const URL_IN = /\b(?:https?|wss?):\/\/[^\s"',;]+/gi;
const MCP_KEYS = [
  "MCP_ORIGIN",
  "IDP_AUTHORIZE_URL",
  "IDP_ISSUER",
  "OAUTH_KV",
  "RENTER_SEAL_SECRET",
  "DASHBOARD_SESSION_SECRET",
  "DASHBOARD_ORIGIN",
];
const MCP_CLASSES = ["RenterDO", "McpSessionDO"];
/** Top-level config keys that would give the script a capability outside itself. */
const CAPABILITY_KEYS = [
  "kv_namespaces",
  "d1_databases",
  "r2_buckets",
  "queues",
  "hyperdrive",
  "vectorize",
  "ai",
  "browser",
  "images",
  "dispatch_namespaces",
  "mtls_certificates",
  "send_email",
  "analytics_engine_datasets",
  "secrets_store_secrets",
  "workflows",
  "tail_consumers",
  "unsafe",
  "containers",
  "pipelines",
  "logfwdr",
  "version_metadata",
  "wasm_modules",
  "text_blobs",
  "data_blobs",
  "outbound",
  "triggers",
  "durable_objects_external",
];
const PUBLIC_KEYS = ["route", "routes", "workers_dev", "preview_urls", "zone_id", "zone_name", "env"];
const TEST_ONLY = [
  "dumpTables",
  "alarmState",
  "holdNextSettle",
  "releaseSettle",
  "setDown",
  "probeFetch",
  "testOp",
  "payg_test_fault",
  "TEST_PROVIDER_DOWN",
  "test reset",
  "__test/egress",
];
const NETWORK_EXTERNALS = /^(cloudflare:sockets|node:(net|tls|http|https|http2|dgram|dns|child_process|worker_threads))$/;

const add = (out: CfRefusal[], code: CfRefusalCode, detail: string) => {
  if (!out.some((r) => r.code === code && r.detail === detail)) out.push({ code, detail });
};

/** Every string inside a JSON value, with its path. */
function strings(v: unknown, path: string, out: [string, string][] = []): [string, string][] {
  if (typeof v === "string") out.push([path, v]);
  else if (Array.isArray(v)) for (const [i, x] of v.entries()) strings(x, `${path}[${i}]`, out);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) strings(x, `${path}.${k}`, out);
  return out;
}

/** Checks on the parsed deploy config. */
export function checkConfig(cfg: unknown): CfRefusal[] {
  const out: CfRefusal[] = [];
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    add(out, "CF6W_CONFIG_INVALID", "the config is not a JSON object");
    return out;
  }
  const c = cfg as Record<string, any>;
  const reviewed = stagingWranglerConfig() as Record<string, unknown>;

  // Vars: MOCK only, no live, settlement, signer, secret or remote MCP setting.
  const vars = (c.vars ?? {}) as Record<string, unknown>;
  if (typeof vars !== "object" || Array.isArray(vars)) add(out, "CF6W_CONFIG_INVALID", "vars is not an object");
  if (vars.PAYG_PAYMENT_MODE !== "mock") add(out, "CF6W_LIVE_SETTING", "vars.PAYG_PAYMENT_MODE must be mock");
  if (vars.PAYG_DEPLOY_ENV !== "staging") add(out, "CF6W_LIVE_SETTING", "vars.PAYG_DEPLOY_ENV must be staging");
  if (vars.PAYG_DEMO_DATA !== undefined) {
    if (vars.PAYG_PAYMENT_MODE !== "mock" || vars.PAYG_DEPLOY_ENV !== "staging")
      add(out, "CF6W_DEMO_DATA_NOT_MOCK", "vars.PAYG_DEMO_DATA is allowed only with PAYG_PAYMENT_MODE=mock in staging");
    if (vars.PAYG_DEMO_DATA !== "1" && vars.PAYG_DEMO_DATA !== "0")
      add(out, "CF6W_DEMO_DATA_NOT_MOCK", "vars.PAYG_DEMO_DATA must be 1 or 0");
  }
  if (vars.PAYG_PUBLIC_READONLY !== undefined && vars.PAYG_PUBLIC_READONLY !== "1" && vars.PAYG_PUBLIC_READONLY !== "0")
    add(out, "CF6W_UNREVIEWED_SETTING", "vars.PAYG_PUBLIC_READONLY must be 1 or 0");
  for (const k of Object.keys(vars)) {
    if (LIVE_VARS.includes(k)) add(out, "CF6W_LIVE_SETTING", `vars.${k}`);
    if (SETTLEMENT_VARS.includes(k)) add(out, "CF6W_SETTLEMENT_CONFIGURED", `vars.${k}`);
    if (SIGNER_VAR.test(k)) add(out, "CF6W_SIGNER_CONFIGURED", `vars.${k}`);
    if (MCP_KEYS.includes(k)) add(out, "CF6W_REMOTE_MCP", `vars.${k}`);
    if ((STAGING_ROLE.secrets as readonly string[]).includes(k) || SECRET_NAME.test(k)) add(out, "CF6W_SECRET_IN_CONFIG", `vars.${k}`);
  }
  for (const [path, s] of strings(c, "config")) {
    if (LIVE_ENDPOINT.test(s)) add(out, "CF6W_LIVE_SETTING", `${path} names a real network or a Gate E1 ack`);
    for (const u of s.match(URL_IN) ?? [])
      if (u !== STAGING.origin) add(out, "CF6W_SETTLEMENT_CONFIGURED", `${path} holds a URL other than PUBLIC_ORIGIN`);
  }

  // Bindings: only the reviewed DOs, self service bindings and ASSETS.
  for (const k of CAPABILITY_KEYS) if (c[k] !== undefined) add(out, "CF6W_NETWORK_CAPABILITY", k);
  const kv = Array.isArray(c.kv_namespaces) ? c.kv_namespaces : [];
  if (kv.some((x: any) => x?.binding === "OAUTH_KV")) add(out, "CF6W_REMOTE_MCP", "kv_namespaces OAUTH_KV");
  const services = Array.isArray(c.services) ? c.services : c.services === undefined ? [] : null;
  if (services === null) add(out, "CF6W_CONFIG_INVALID", "services is not an array");
  for (const s of services ?? []) {
    if (s?.service !== STAGING.name) add(out, "CF6W_NETWORK_CAPABILITY", `services ${String(s?.binding)} binds another script`);
    else if (!(STAGING_ENTRYPOINTS as readonly string[]).includes(s?.entrypoint))
      add(out, "CF6W_UNREVIEWED_SETTING", `services ${String(s?.binding)} entrypoint`);
    if (s?.binding === "MCP" || s?.binding === "IDP") add(out, "CF6W_REMOTE_MCP", `services ${s.binding}`);
  }
  const doBindings = Array.isArray(c.durable_objects?.bindings) ? c.durable_objects.bindings : [];
  for (const d of doBindings) {
    if (MCP_CLASSES.includes(d?.class_name)) add(out, "CF6W_REMOTE_MCP", `durable_objects ${d.class_name}`);
    if (d?.script_name !== undefined) add(out, "CF6W_NETWORK_CAPABILITY", `durable_objects ${String(d?.name)} uses another script`);
  }
  for (const m of Array.isArray(c.migrations) ? c.migrations : [])
    for (const cls of [...(m?.new_sqlite_classes ?? []), ...(m?.new_classes ?? [])])
      if (MCP_CLASSES.includes(cls)) add(out, "CF6W_REMOTE_MCP", `migrations ${cls}`);

  // Public surface: the one Access-protected custom domain, nothing else.
  if (c.workers_dev !== false) add(out, "CF6W_PUBLIC_SURFACE", "workers_dev must be false");
  if (c.preview_urls !== false) add(out, "CF6W_PUBLIC_SURFACE", "preview_urls must be false");
  if (c.route !== undefined) add(out, "CF6W_PUBLIC_SURFACE", "route");
  if (c.env !== undefined) add(out, "CF6W_PUBLIC_SURFACE", "env (named environments are not reviewed)");
  if (!isDeepStrictEqual(c.routes, reviewed.routes))
    add(out, "CF6W_PUBLIC_SURFACE", `routes must be exactly [{ pattern: "${STAGING.hostname}", custom_domain: true }]`);
  if (c.name !== STAGING.name) add(out, "CF6W_UNREVIEWED_SETTING", `name must be ${STAGING.name}`);

  // Anything else that differs from the reviewed layout.
  for (const k of Object.keys(c))
    if (!(k in reviewed) && !CAPABILITY_KEYS.includes(k) && !PUBLIC_KEYS.includes(k)) add(out, "CF6W_UNREVIEWED_SETTING", k);
  if (out.length === 0)
    for (const k of Object.keys(reviewed))
      if (!isDeepStrictEqual(c[k], reviewed[k])) add(out, "CF6W_UNREVIEWED_SETTING", `${k} differs from the reviewed layout`);
  return out;
}

/** Checks on the environment of the deploying shell (names only, values never reported). */
export function checkEnv(env: Record<string, string | undefined>, label = "env"): CfRefusal[] {
  const out: CfRefusal[] = [];
  const demo = env.PAYG_DEMO_DATA;
  if (demo !== undefined && demo !== "" && demo !== "0") {
    if (env.PAYG_PAYMENT_MODE !== undefined && env.PAYG_PAYMENT_MODE !== "" && env.PAYG_PAYMENT_MODE !== "mock")
      add(out, "CF6W_DEMO_DATA_NOT_MOCK", `${label}.PAYG_DEMO_DATA with a PAYG_PAYMENT_MODE other than mock`);
    if (demo !== "1") add(out, "CF6W_DEMO_DATA_NOT_MOCK", `${label}.PAYG_DEMO_DATA must be 1 or 0`);
  }
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || v === "") continue;
    if (LIVE_VARS.includes(k)) add(out, "CF6W_LIVE_SETTING", `${label}.${k}`);
    if (k === "PAYG_PAYMENT_MODE" && v !== "mock") add(out, "CF6W_LIVE_SETTING", `${label}.${k} must be mock`);
    if (SETTLEMENT_VARS.includes(k)) add(out, "CF6W_SETTLEMENT_CONFIGURED", `${label}.${k}`);
    if (SIGNER_VAR.test(k)) add(out, "CF6W_SIGNER_CONFIGURED", `${label}.${k}`);
    if (/^gate-e1:/i.test(v)) add(out, "CF6W_LIVE_SETTING", `${label}.${k} holds a Gate E1 ack`);
    if (/^(PAYG_|PROVIDER_|FACILITATOR|ALGOD|INDEXER|ALGORAND|X402)/.test(k) && LIVE_ENDPOINT.test(v))
      add(out, "CF6W_LIVE_SETTING", `${label}.${k} names a real network`);
  }
  return out;
}

/** KEY=VALUE lines (wrangler's .dev.vars format); comments and blanks ignored. */
export function parseDotVars(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m && !line.trim().startsWith("#")) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

/**
 * The only apps/rental-mcp modules the staging bundle may carry: exactly what the reviewed CF-2/CF-3
 * role bundles carry (cf2-bundle-scan): the MOCK constants and the mock facilitator's signature check
 * (MockFacilitatorDO verifies MOCK payment payloads). No coordinator, signer, journal, policy, keystore,
 * unlock, live module, runtime or MCP server.
 */
export const ALLOWED_RENTAL_MCP_INPUTS = new Set([
  "apps/rental-mcp/src/runtime/mock-constants.ts",
  "apps/rental-mcp/src/runtime/mock-facilitator-core.ts",
  "apps/rental-mcp/src/config.ts",
  "apps/rental-mcp/src/payments/algorand.ts",
  "apps/rental-mcp/src/payments/canonical.ts",
  "apps/rental-mcp/src/payments/intent.ts",
]);

/** Scan of the built bundle (the file `wrangler deploy` uploads). */
export function checkBundle(text: string, inputs: string[], externals: string[]): CfRefusal[] {
  const out: CfRefusal[] = [];
  for (const i of inputs) {
    if (i.startsWith("apps/rental-mcp/") && !ALLOWED_RENTAL_MCP_INPUTS.has(i)) add(out, "CF6W_PAYMENT_CORE_IN_BUNDLE", i);
    if (i.startsWith("apps/cloudflare/src/mcp/") && i !== "apps/cloudflare/src/mcp/renter-identity.ts") add(out, "CF6W_REMOTE_MCP", i);
    if (i.includes("workers-oauth-provider") || i.includes("@modelcontextprotocol")) add(out, "CF6W_REMOTE_MCP", i);
    if (
      /apps\/(rental-server\/src\/(main|launch-providers|check-instances)|composite-provider\/src\/main|device-sim\/src\/main)\.ts$/.test(i)
    )
      add(out, "CF6W_NETWORK_CAPABILITY", `Node entry point ${i}`);
    if (/\/test\/|apps\/e2e\//.test(i)) add(out, "CF6W_TEST_CODE_IN_BUNDLE", i);
  }
  for (const e of externals) if (NETWORK_EXTERNALS.test(e)) add(out, "CF6W_NETWORK_CAPABILITY", `bundle imports ${e}`);
  if (/from\s+["']node:sqlite["']/.test(text)) add(out, "CF6W_BUNDLE_INVALID", "bundle imports node:sqlite");
  if (!text.includes("NETWORK_REFUSED")) add(out, "CF6W_NETWORK_CAPABILITY", "bundle lacks the fetch guard");
  if (/https?:\/\/127\.0\.0\.1:\d+/.test(text)) add(out, "CF6W_SETTLEMENT_CONFIGURED", "bundle holds a loopback settlement URL literal");
  for (const s of TEST_ONLY) if (text.includes(s)) add(out, "CF6W_TEST_CODE_IN_BUNDLE", `bundle contains ${s}`);
  const defines = (c: string) => new RegExp(`(class ${c}\\b|\\b${c} = class\\b)`).test(text);
  for (const c of MCP_CLASSES) if (defines(c)) add(out, "CF6W_REMOTE_MCP", `bundle defines ${c}`);
  for (const c of Object.values(STAGING_ROLE.durableObjects)) if (!defines(c)) add(out, "CF6W_BUNDLE_INVALID", `bundle lacks ${c}`);
  const exported = /export\s*\{([^}]*)\}\s*;?\s*$/m.exec(text)?.[1] ?? "";
  const names = new Set(
    exported.split(",").map(
      (x) =>
        x
          .trim()
          .split(/\s+as\s+/)
          .pop() ?? "",
    ),
  );
  for (const n of [...STAGING_ENTRYPOINTS, ...Object.values(STAGING_ROLE.durableObjects), "default"])
    if (!names.has(n)) add(out, "CF6W_BUNDLE_INVALID", `bundle does not export ${n}`);
  return out;
}

export interface CfPreflightOptions {
  configPath?: string;
  env?: Record<string, string | undefined>;
  /** Where the deployable bundle is written (default apps/cloudflare/dist/staging, git-ignored). */
  outDir?: string;
  /** Skip the build and bundle scan (config/env unit tests only). */
  skipBundle?: boolean;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_ASSET_BYTES = 1024 * 1024;

/**
 * Content checks of the public files beyond the allow-list: every image is a PNG of the expected size, the
 * deck is a PDF with one page per slide, and each file stays small (the site is read-only and static).
 * The landing pages stay within the CSP (no inline script, style or event handler; scripts only from
 * self), /pitch has one HTML slide per deck page, and the deck script makes no request and runs no
 * string as code.
 */
export function checkPublicAssets(dir: string): CfRefusal[] {
  const out: CfRefusal[] = [];
  const png = (f: string, w?: number, h?: number) => {
    const b = readFileSync(join(dir, f));
    if (!b.subarray(0, 8).equals(PNG_MAGIC)) return add(out, "CF6W_BUNDLE_INVALID", `${f}: not a PNG`);
    if (w !== undefined && (b.readUInt32BE(16) !== w || b.readUInt32BE(20) !== h))
      add(out, "CF6W_BUNDLE_INVALID", `${f}: expected ${w}x${h}`);
  };
  for (const f of STAGING_ASSET_FILES)
    if (readFileSync(join(dir, f)).length > MAX_ASSET_BYTES) add(out, "CF6W_BUNDLE_INVALID", `${f}: larger than 1 MiB`);
  png("favicon-16.png", 16, 16);
  png("favicon-32.png", 32, 32);
  png("og-image.png", 1200, 630);
  for (let i = 1; i <= PITCH_SLIDE_COUNT; i++) png(`slide-${i}.png`, 1280, 720);
  const pdf = readFileSync(join(dir, "payg-pitch-deck.pdf")).toString("latin1");
  if (!pdf.startsWith("%PDF-")) add(out, "CF6W_BUNDLE_INVALID", "payg-pitch-deck.pdf: not a PDF");
  else if ((pdf.match(/\/Type\s*\/Page\b/g) ?? []).length !== PITCH_SLIDE_COUNT)
    add(out, "CF6W_BUNDLE_INVALID", `payg-pitch-deck.pdf: expected ${PITCH_SLIDE_COUNT} pages`);
  for (const f of ["landing.html", "pitch.html"]) {
    const html = readFileSync(join(dir, f), "utf8");
    if (/<style\b|\sstyle\s*=|\son[a-z]+\s*=/i.test(html)) add(out, "CF6W_BUNDLE_INVALID", `${f}: inline style or event handler`);
    for (const m of html.matchAll(/<script\b([^>]*)>/gi))
      if (!/\ssrc="\/[a-z0-9-]+\.js"/i.test(m[1])) add(out, "CF6W_BUNDLE_INVALID", `${f}: script not loaded from self`);
    if (/<(iframe|object|embed)\b/i.test(html)) add(out, "CF6W_BUNDLE_INVALID", `${f}: embedded content`);
  }
  const pitch = readFileSync(join(dir, "pitch.html"), "utf8");
  if ((pitch.match(/<section class="slide[ "]/g) ?? []).length !== PITCH_SLIDE_COUNT)
    add(out, "CF6W_BUNDLE_INVALID", `pitch.html: expected ${PITCH_SLIDE_COUNT} slides`);
  const js = readFileSync(join(dir, "pitch.js"), "utf8");
  if (/\b(fetch|XMLHttpRequest|WebSocket|EventSource|eval|Function|importScripts)\s*\(|\bsendBeacon\b|\bimport\s*\(/.test(js))
    add(out, "CF6W_BUNDLE_INVALID", "pitch.js: makes a request or evaluates code");
  return out;
}

export async function cfPreflight(o: CfPreflightOptions = {}): Promise<CfPreflightReport> {
  const configPath = o.configPath ?? STAGING_WRANGLER_FILE;
  const refusals: CfRefusal[] = [];
  const report: CfPreflightReport = {
    ok: false,
    mode: "MOCK",
    worker: STAGING.name,
    hostname: STAGING.hostname,
    config: relative(REPO_ROOT, configPath),
    refusals,
  };
  let cfg: unknown = null;
  try {
    cfg = parseStagingJsonc(readFileSync(configPath, "utf8"));
  } catch {
    add(refusals, "CF6W_CONFIG_INVALID", "missing or not JSON (only full-line // comments are allowed)");
  }
  if (cfg !== null) refusals.push(...checkConfig(cfg));
  refusals.push(...checkEnv(o.env ?? process.env));
  const dotVars = join(o.configPath ? join(configPath, "..") : STAGING_WRANGLER_DIR, ".dev.vars");
  if (existsSync(dotVars)) {
    const dv = parseDotVars(readFileSync(dotVars, "utf8"));
    refusals.push(...checkEnv(dv, ".dev.vars"));
    for (const k of Object.keys(dv)) if (MCP_KEYS.includes(k)) add(refusals, "CF6W_REMOTE_MCP", `.dev.vars.${k}`);
  }
  if (!o.skipBundle) {
    const outDir = o.outDir ?? STAGING_DIST_DIR;
    const built = await buildStagingWorker({ outDir });
    const text = readFileSync(built.script.path, "utf8");
    refusals.push(...checkBundle(text, built.script.inputs, built.script.externals));
    const assets = readdirSync(built.assetsDir).sort();
    if (!isDeepStrictEqual(assets, [...STAGING_ASSET_FILES].sort())) add(refusals, "CF6W_BUNDLE_INVALID", "unexpected Static Assets files");
    else refusals.push(...checkPublicAssets(built.assetsDir));
    report.bundle = {
      path: relative(REPO_ROOT, built.script.path),
      sha256: createHash("sha256").update(text).digest("hex"),
      bytes: Buffer.byteLength(text),
      inputs: built.script.inputs.length,
    };
  }
  report.ok = refusals.length === 0;
  if (!o.skipBundle && o.outDir === undefined)
    writeFileSync(join(STAGING_DIST_DIR, "preflight.json"), `${JSON.stringify({ ...report, at: new Date().toISOString() }, null, 2)}\n`);
  return report;
}
