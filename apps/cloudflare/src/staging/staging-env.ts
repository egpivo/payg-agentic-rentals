// The reviewed MOCK staging configuration (Task 015 CF-6W, docs/operations/cf6w-workers-deploy.md), shared
// by the read-only front (staging-worker.ts) and the MOCK demo seeder (demo-seed.ts). Fail closed: any
// live, settlement-URL, signer or remote MCP setting, a missing/short secret, or a demo seed outside
// MOCK refuses. Never echoes a value.
import type { DurableObjectNamespace, Fetcher, Stub } from "cloudflare:workers";
import { assertMockOnlyEnv } from "../fetch-guard.ts";
import { assertHostedMcpMockOnly } from "../mcp/renter-identity.ts";
import type MockFacilitator from "../mock-facilitator-worker.ts";
import { requireMaster } from "../secrets.ts";
import type { DemoRenterDO } from "./demo-seed.ts";

export interface StagingEnv {
  ROUTER: Fetcher;
  FACILITATOR: Stub<MockFacilitator>;
  ASSETS: Fetcher;
  /** The MOCK demo seeder (demo-seed.ts). Used only when PAYG_DEMO_DATA=1. */
  DEMO_RENTER: DurableObjectNamespace<DemoRenterDO>;
  PAYG_DEPLOY_ENV: string;
  PAYG_PAYMENT_MODE: string;
  /** "1": the dashboard API shows the MOCK demo renter (seeded lazily on first read). Unset or "0": off. */
  PAYG_DEMO_DATA?: string;
  /**
   * "1": public read-only mode. The front skips only its Access-header check (accessAllowed); every
   * other check stays (GET only, Host, Origin, MOCK-only refusal, 404s, headers, no CORS). Unset or
   * "0" (the default): the Access headers are required. Owner steps: docs/operations/cf6w-workers-deploy.md
   * "Public read-only mode".
   */
  PAYG_PUBLIC_READONLY?: string;
  /** https://payg.egpivo.dev (Host check). */
  PUBLIC_ORIGIN: string;
  /** Comma-separated individual e-mail addresses (the Access policy's allow-list, repeated here). */
  ACCESS_ALLOWED_EMAILS: string;
  INTROSPECT_MASTER: string;
  COMPOSITE_SEAL_SECRET: string;
  [k: string]: unknown;
}

const ORIGIN_RE = /^https:\/\/[a-z0-9.-]+$/;
const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
/**
 * Settings that belong to the remote MCP / OAuth (CF-4/CF-5 sign-in) or to signing. Their presence
 * means someone is trying to turn on what this deployment leaves out: refuse.
 */
const NOT_IN_STAGING = [
  "MCP_ORIGIN",
  "IDP_AUTHORIZE_URL",
  "IDP_ISSUER",
  "OAUTH_KV",
  "RENTER_DO",
  "MCP_SESSION",
  "MCP",
  "IDP",
  "RENTER_SEAL_SECRET",
  "DASHBOARD_SESSION_SECRET",
  "DASHBOARD_ORIGIN",
];
const SIGNER_KEY_RE = /MNEMONIC|SEED|PRIVATE_KEY|SIGNER|KMD|WALLET|PASSPHRASE|KEYSTORE|ALGOD_TOKEN/i;

export class StagingConfigError extends Error {
  constructor(
    readonly code:
      | "STAGING_CONFIG_INVALID"
      | "LIVE_MODE_NOT_AUTHORIZED"
      | "REMOTE_MCP_NOT_AUTHORIZED"
      | "SIGNER_NOT_ALLOWED"
      | "DEMO_DATA_NOT_MOCK",
    message: string,
  ) {
    super(message);
  }
}

/** PAYG_DEMO_DATA: "1" on, unset or "0" off, anything else refused. */
export function demoDataOn(env: Record<string, unknown>): boolean {
  const v = env.PAYG_DEMO_DATA;
  if (v === undefined || v === "0") return false;
  if (v === "1") return true;
  throw new StagingConfigError("STAGING_CONFIG_INVALID", "PAYG_DEMO_DATA must be 1, 0 or unset");
}

/** PAYG_PUBLIC_READONLY: "1" on, unset or "0" off (default), anything else refused. */
export function publicReadonlyOn(env: Record<string, unknown>): boolean {
  const v = env.PAYG_PUBLIC_READONLY;
  if (v === undefined || v === "0") return false;
  if (v === "1") return true;
  throw new StagingConfigError("STAGING_CONFIG_INVALID", "PAYG_PUBLIC_READONLY must be 1, 0 or unset");
}

/** Fail closed on anything but the reviewed MOCK staging configuration. Never echoes a value. */
export function assertStagingEnv(env: StagingEnv): {
  origin: string;
  allowed: string[];
  demoData: boolean;
  publicReadonly: boolean;
} {
  // The demo seeder exists only in MOCK staging: checked first, so its refusal names it.
  const demoData = demoDataOn(env);
  if (demoData && (env.PAYG_PAYMENT_MODE !== "mock" || env.PAYG_DEPLOY_ENV !== "staging"))
    throw new StagingConfigError("DEMO_DATA_NOT_MOCK", "PAYG_DEMO_DATA is allowed only with PAYG_PAYMENT_MODE=mock in staging");
  assertMockOnlyEnv(env);
  assertHostedMcpMockOnly(env);
  if (env.PAYG_DEPLOY_ENV !== "staging") throw new StagingConfigError("STAGING_CONFIG_INVALID", "PAYG_DEPLOY_ENV must be staging");
  if (env.PAYG_PAYMENT_MODE !== "mock") throw new StagingConfigError("LIVE_MODE_NOT_AUTHORIZED", "PAYG_PAYMENT_MODE must be mock");
  for (const k of NOT_IN_STAGING)
    if (env[k] !== undefined) throw new StagingConfigError("REMOTE_MCP_NOT_AUTHORIZED", `${k} is not part of the staging deployment`);
  for (const k of Object.keys(env))
    if (SIGNER_KEY_RE.test(k)) throw new StagingConfigError("SIGNER_NOT_ALLOWED", `${k} is not allowed: staging is MOCK only`);
  requireMaster(env.INTROSPECT_MASTER, "INTROSPECT_MASTER");
  requireMaster(env.COMPOSITE_SEAL_SECRET, "COMPOSITE_SEAL_SECRET");
  const origin = String(env.PUBLIC_ORIGIN ?? "");
  if (!ORIGIN_RE.test(origin)) throw new StagingConfigError("STAGING_CONFIG_INVALID", "PUBLIC_ORIGIN must be an https origin");
  const allowed = String(env.ACCESS_ALLOWED_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0 || !allowed.every((e) => EMAIL_RE.test(e)))
    throw new StagingConfigError("STAGING_CONFIG_INVALID", "ACCESS_ALLOWED_EMAILS must list individual e-mail addresses");
  return { origin, allowed, demoData, publicReadonly: publicReadonlyOn(env) };
}

/** Task 016: `/evidence` is a fixed redirect to the evidence map on GitHub (no evidence backend). */
export const EVIDENCE_URL = "https://github.com/egpivo/payg-agentic-rentals/blob/main/docs/submission/evidence-map.md";
