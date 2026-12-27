// `npm run payg:preflight` (Task 015 CF-6a): the MOCK preflight refusal check on its own.
// Exit 0 = every check passed (safe to start); exit 3 = refused for safety (see "refusals"; never retry);
// exit 75 = only transient refusals (a port still in use, a runtime still running; retry later).
// Nothing is ever started.
// Used as ExecStartPre of payg-demo.service and before each start by deploy/cf6/payg-supervise.sh.
import { emit, planFromEnv } from "./cli.ts";
import { preflight, refusalExitCode } from "./preflight.ts";

const plan = planFromEnv("payg.preflight");
const r = await preflight(plan);
emit("payg.preflight", { ...r });
process.exit(r.ok ? 0 : refusalExitCode(r));
