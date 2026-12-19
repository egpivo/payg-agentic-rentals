// Provider instance configuration (Task 007.2, Gate C2). One JSON file per provider instance;
// several instances of the same rental-server/device-sim code run side by side, differing only
// in configuration. Nothing here knows what a provider sells: identity, catalogue, prices,
// storage, payTo, port and device specs all come from the file.
//
// Secrets never live in the config file. `introspectSecretEnv` names the environment variable
// that holds the instance's device → server introspection secret; it is resolved at load time.
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { ALGORAND_TESTNET, type Resource, USDC_TESTNET_ASA } from "@payg/rental-domain";
import { isValidAlgorandAddress } from "@x402/avm";
import { z } from "zod";

export class ProviderConfigError extends Error {}

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "lowercase letters, digits and '-' (max 63)");
const port = z.number().int().min(1).max(65535);
const baseUnits = z.string().regex(/^[1-9][0-9]{0,18}$/, "USDC base units as a positive decimal string");

const resourceSchema = z
  .object({
    resourceId: id,
    type: z.string().min(1).max(64),
    title: z.string().min(1).max(200),
    exclusive: z.boolean().default(true),
    pricing: z.array(z.object({ durationSec: z.number().int().positive(), amount: baseUnits }).strict()).min(1),
    holdSec: z.number().int().positive().max(3600),
    operations: z.array(z.string().min(1).max(64)).min(1),
    /** Explicit permission for composite providers to compose/resell this resource (default false). */
    resaleAllowed: z.boolean().default(false),
    device: z
      .object({ model: z.string().min(1).max(64), firmware: z.string().min(1).max(64) })
      .strict()
      .optional(),
  })
  .strict();

export const providerConfigSchema = z
  .object({
    providerId: id,
    displayName: z.string().min(1).max(200).optional(),
    payTo: z.string().refine((a) => isValidAlgorandAddress(a), "must be a valid Algorand address"),
    port,
    dbPath: z.string().min(1),
    introspectSecretEnv: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/, "environment variable name"),
    device: z.object({ port, rentalServerUrl: z.string().url().optional() }).strict().optional(),
    timing: z
      .object({
        settleSafetySec: z.number().int().nonnegative().default(15),
        renewSafetySec: z.number().int().nonnegative().default(45),
        quoteSec: z.number().int().positive().default(60),
      })
      .strict()
      .default({ settleSafetySec: 15, renewSafetySec: 45, quoteSec: 60 }),
    catalog: z
      .array(resourceSchema)
      .min(1)
      .refine((rs) => new Set(rs.map((r) => r.resourceId)).size === rs.length, "duplicate resourceId within one provider"),
  })
  .strict();

export type ProviderConfigFile = z.infer<typeof providerConfigSchema>;

/** A loaded, validated instance: file contents plus the resolved (never logged) secret. */
export interface ProviderInstance extends ProviderConfigFile {
  /** Absolute DB path (relative paths resolve against the config file's directory). */
  dbPath: string;
  introspectSecret: string;
  source: string;
}

/** Validate a parsed config object. `env` supplies the introspection secret. */
export function parseProviderConfig(raw: unknown, env: NodeJS.ProcessEnv, source = "<inline>", baseDir = process.cwd()): ProviderInstance {
  const r = providerConfigSchema.safeParse(raw);
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new ProviderConfigError(`${source}: invalid provider config: ${msg}`);
  }
  const cfg = r.data;
  const secret = env[cfg.introspectSecretEnv] ?? "";
  if (secret.length < 16)
    throw new ProviderConfigError(`${source}: ${cfg.introspectSecretEnv} must hold a secret of at least 16 characters`);
  const dbPath = isAbsolute(cfg.dbPath) ? cfg.dbPath : resolve(baseDir, cfg.dbPath);
  return { ...cfg, dbPath, introspectSecret: secret, source };
}

export function loadProviderConfig(file: string, env: NodeJS.ProcessEnv = process.env): ProviderInstance {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new ProviderConfigError(`${file}: cannot read provider config: ${(e as Error).message}`);
  }
  return parseProviderConfig(raw, env, file, dirname(resolve(file)));
}

/** The domain catalogue for an instance: every resource pays this provider's own payTo. */
export function catalogOf(cfg: Pick<ProviderInstance, "catalog" | "payTo">): Resource[] {
  return cfg.catalog.map((r) => ({
    resourceId: r.resourceId,
    type: r.type,
    title: r.title,
    exclusive: r.exclusive,
    available: true,
    pricing: r.pricing.map((p) => ({ ...p })),
    asset: { network: ALGORAND_TESTNET, asaId: USDC_TESTNET_ASA, decimals: 6 },
    payTo: cfg.payTo,
    holdSec: r.holdSec,
    refundPolicy: "none",
    operations: [...r.operations],
    resaleAllowed: r.resaleAllowed === true,
  }));
}

/** Device-simulator specs for an instance's catalogue. */
export function deviceSpecsOf(cfg: Pick<ProviderInstance, "catalog">) {
  return cfg.catalog.map((r) => ({
    resourceId: r.resourceId,
    model: r.device?.model ?? "SIM-GENERIC",
    firmware: r.device?.firmware ?? "0.0.0-sim",
    operations: [...r.operations],
  }));
}

/**
 * Instances launched together must not share state or credentials. Returns every conflict
 * found (empty = OK). Compared: providerId, dbPath, payTo, server/device ports, secret env
 * variable name and resolved secret value.
 */
export function findInstanceConflicts(instances: ProviderInstance[]): string[] {
  const conflicts: string[] = [];
  const seen = new Map<string, string>();
  const claim = (kind: string, value: string, who: string, show = true) => {
    const key = `${kind}\u0000${value}`;
    const prev = seen.get(key);
    if (prev && prev !== who) conflicts.push(`${kind} shared by ${prev} and ${who}${show ? ` (${value})` : ""}`);
    else seen.set(key, who);
  };
  for (const i of instances) {
    const who = i.providerId;
    claim("providerId", i.providerId, i.source);
    claim("dbPath", resolve(i.dbPath), who);
    claim("payTo", i.payTo, who);
    claim("port", String(i.port), who);
    if (i.device) claim("port", String(i.device.port), `${who}/device`);
    claim("introspectSecretEnv", i.introspectSecretEnv, who);
    claim("introspectSecret", i.introspectSecret, who, false); // value never printed
  }
  return conflicts;
}

export function assertNoInstanceConflicts(instances: ProviderInstance[]): void {
  const c = findInstanceConflicts(instances);
  if (c.length) throw new ProviderConfigError(`refusing to start: provider instances conflict: ${c.join("; ")}`);
}
