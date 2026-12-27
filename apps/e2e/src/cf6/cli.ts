// Task 015 CF-6a: shared CLI plumbing for payg:serve, payg:preflight, payg:reset and payg:health.
//   PAYG_RUNTIME_DIR     required: absolute path of the runtime directory (outside the checkout)
//   PAYG_RUNTIME_CONFIG  optional: another runtime config file (tests); default config/cf6/runtime.json
// Every outcome is one JSON line on stdout; nothing secret is ever printed.
import { buildPlan, loadRuntimeConfig, RuntimeConfigError, type RuntimePlan } from "./plan.ts";

export const emit = (event: string, fields: Record<string, unknown> = {}) =>
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`);

/** Resolve the plan from the environment, or print a refusal and exit 3 (nothing started). */
export function planFromEnv(event: string): RuntimePlan {
  const dir = process.env.PAYG_RUNTIME_DIR?.trim();
  try {
    if (!dir) throw new RuntimeConfigError("CF6_DATA_DIR_UNSAFE", "PAYG_RUNTIME_DIR is required (absolute path outside the checkout)");
    const cfgFile = process.env.PAYG_RUNTIME_CONFIG?.trim();
    return buildPlan({ runtimeDir: dir, config: cfgFile ? loadRuntimeConfig(cfgFile) : loadRuntimeConfig() });
  } catch (e) {
    const code = e instanceof RuntimeConfigError ? e.code : "CF6_CONFIG_INVALID";
    emit(event, { ok: false, mode: "MOCK", refusals: [{ code, detail: (e as Error).message }] });
    process.exit(3);
  }
}
