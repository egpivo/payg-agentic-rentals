// Composite Provider configuration (Task 007.3). One JSON file per composite provider instance.
// Nothing here knows what is being composed: every composite resource, its components (by
// provider URL + resourceId) and their free `role` labels come from the file. The example
// configuration lives in config/composites/*.example.json.
//
// Secrets never live in the file: `introspectSecretEnv` names the env var holding the secret.
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { isValidAlgorandAddress } from "@x402/avm";
import { z } from "zod";

export class CompositeConfigError extends Error {}

const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "lowercase letters, digits and '-' (max 63)");
const port = z.number().int().min(1).max(65535);
const baseUnits = z.string().regex(/^[1-9][0-9]{0,18}$/, "USDC base units as a positive decimal string");
const httpUrl = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//.test(u), "http(s) URL");

const componentSchema = z
  .object({
    /** Free label used for routing operations ("<role>/<operation>"); never interpreted otherwise. */
    role: id,
    /** Base URL of the component's provider (ordinary rental protocol). */
    providerUrl: httpUrl,
    /** Base URL of the component's access endpoint (`POST /device/:resourceId/operations`). */
    accessUrl: httpUrl,
    resourceId: id,
    /** Duration bought from the component; must be one of its price tiers and cover the composite duration + skew. */
    durationSec: z.number().int().positive(),
  })
  .strict();

const compositeResourceSchema = z
  .object({
    resourceId: id,
    type: z.string().min(1).max(64),
    title: z.string().min(1).max(200),
    /** Fixed customer price for durationSec (base units); must cover the sum of component prices. */
    price: baseUnits.optional(),
    /**
     * C4-F1: cost-plus pricing. When set, the customer price = sum of the current component quotes
     * + markup, re-computed whenever a component quote is refreshed (a total-price change before
     * payment requires a renewed customer authorization). Exactly one of price / markup.
     */
    markup: baseUnits.optional(),
    durationSec: z.number().int().positive(),
    /** Upper bound for the customer hold; the effective hold is nested inside every component hold. */
    holdSec: z.number().int().positive().max(3600),
    /** Whether another composite may compose/resell this composite (default false). */
    resaleAllowed: z.boolean().default(false),
    components: z
      .array(componentSchema)
      .min(1)
      .refine((cs) => new Set(cs.map((c) => c.role)).size === cs.length, "duplicate role within one composite"),
  })
  .strict()
  .refine((r) => (r.price === undefined) !== (r.markup === undefined), "exactly one of price / markup");

export const compositeConfigSchema = z
  .object({
    providerId: id,
    displayName: z.string().min(1).max(200).optional(),
    /** The base URL customers use; with payTo it forms the canonical provider identity. */
    publicUrl: httpUrl,
    payTo: z.string().refine((a) => isValidAlgorandAddress(a), "must be a valid Algorand address"),
    port,
    dbPath: z.string().min(1),
    /**
     * C3-P2-3: file holding the 32-byte key (base64 or hex) that encrypts component renterKeys and
     * access tokens at rest. Must be mode 0600. Default: `<dbPath>.orchestration.key`, created
     * 0600 on first start. A key file, never an env var.
     */
    secretsKeyFile: z.string().min(1).optional(),
    introspectSecretEnv: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/, "environment variable name"),
    timing: z
      .object({
        settleSafetySec: z.number().int().nonnegative().default(15),
        renewSafetySec: z.number().int().nonnegative().default(45),
        quoteSec: z.number().int().positive().default(60),
      })
      .strict()
      .default({ settleSafetySec: 15, renewSafetySec: 45, quoteSec: 60 }),
    composition: z
      .object({
        activationBudgetSec: z.number().int().positive().default(20),
        skewSec: z.number().int().nonnegative().default(5),
        /** Max age (s) of a component observation that may back access. */
        obsWindowSec: z.number().int().positive().default(30),
        /**
         * C3-P2-2: max seconds a paid composite may stay ACQUIRING. Persisted per rental when
         * acquisition starts; on expiry → REFUND_DUE (C3-F2) (never ACTIVE).
         */
        acquisitionDeadlineSec: z.number().int().positive().max(86_400).default(120),
        /** C4-F1: lifetime (s) of a quote this composite derives for a component or issues to a customer. */
        quoteTtlSec: z.number().int().positive().max(3600).default(60),
      })
      .strict()
      .default({ activationBudgetSec: 20, skewSec: 5, obsWindowSec: 30, acquisitionDeadlineSec: 120, quoteTtlSec: 60 }),
    /** Only "mock" exists in 007.3: Task 008 provides the real shared financial authority. */
    settlement: z.object({ mode: z.literal("mock") }).strict(),
    resources: z
      .array(compositeResourceSchema)
      .min(1)
      .refine((rs) => new Set(rs.map((r) => r.resourceId)).size === rs.length, "duplicate resourceId within one provider"),
  })
  .strict();

export type CompositeConfigFile = z.infer<typeof compositeConfigSchema>;
export type CompositeResourceConfig = CompositeConfigFile["resources"][number];
export type ComponentConfig = CompositeResourceConfig["components"][number];

export interface CompositeInstance extends CompositeConfigFile {
  dbPath: string;
  secretsKeyFile?: string;
  introspectSecret: string;
  source: string;
}

export function parseCompositeConfig(
  raw: unknown,
  env: NodeJS.ProcessEnv,
  source = "<inline>",
  baseDir = process.cwd(),
): CompositeInstance {
  const r = compositeConfigSchema.safeParse(raw);
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new CompositeConfigError(`${source}: invalid composite config: ${msg}`);
  }
  const cfg = r.data;
  const secret = env[cfg.introspectSecretEnv] ?? "";
  if (secret.length < 16)
    throw new CompositeConfigError(`${source}: ${cfg.introspectSecretEnv} must hold a secret of at least 16 characters`);
  const dbPath = isAbsolute(cfg.dbPath) ? cfg.dbPath : resolve(baseDir, cfg.dbPath);
  const secretsKeyFile =
    cfg.secretsKeyFile === undefined
      ? undefined
      : isAbsolute(cfg.secretsKeyFile)
        ? cfg.secretsKeyFile
        : resolve(baseDir, cfg.secretsKeyFile);
  return { ...cfg, dbPath, secretsKeyFile, introspectSecret: secret, source };
}

export function loadCompositeConfig(file: string, env: NodeJS.ProcessEnv = process.env): CompositeInstance {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new CompositeConfigError(`${file}: cannot read composite config: ${(e as Error).message}`);
  }
  return parseCompositeConfig(raw, env, file, dirname(resolve(file)));
}
