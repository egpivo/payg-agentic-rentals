// `npm run payg:health` (Task 015 CF-6a): the §6 local health check, for a watchdog.
// Exit 0 = the dashboard answers mode MOCK on its fixed loopback port; exit 1 otherwise.
import { emit, planFromEnv } from "./cli.ts";
import { postCheck } from "./preflight.ts";

const plan = planFromEnv("payg.health");
const r = await postCheck(plan.dashboard.url);
emit("payg.health", { ok: r.ok, mode: "MOCK", ...(r.code ? { code: r.code } : {}), detail: r.detail });
process.exit(r.ok ? 0 : 1);
