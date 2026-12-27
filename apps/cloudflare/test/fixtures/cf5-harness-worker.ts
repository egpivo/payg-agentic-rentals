// Test-only harness Worker for the CF-5 tests (Task 015). Never part of a deployable build (bundled only
// by the Miniflare tests). The CF-4 harness plus the dashboard: it routes the test's browser, MCP client
// and dashboard requests by host name and exposes the test-build-only debug RPC of the DOs.
// - https://mcp.payg.test/...      -> payg-mcp (OAuth endpoints, /mcp)
// - https://stub-idp.payg.test/... -> payg-stub-idp (sign-in page)
// - http://harness/...             -> test ops (RenterDO, provider/composite DOs, facilitator, DashboardApi)
// - any other host                 -> payg-dashboard (so a foreign Host reaches the dashboard's own check)
import { type DurableObjectNamespace, type Fetcher, WorkerEntrypoint } from "cloudflare:workers";

interface HarnessEnv {
  MCP: Fetcher;
  IDP_WEB: Fetcher;
  DASHBOARD: Fetcher;
  DASH_API: Fetcher;
  RENTER: DurableObjectNamespace;
  COMPOSITE: Fetcher;
  PROVIDER_INTERNAL: Fetcher;
  FACILITATOR: Fetcher;
}

const json = (v: unknown, status = 200) => Response.json(v ?? null, { status });
const RENTER_OPS = ["dumpTables", "stats", "logs", "evict", "dashboardExists", "dashboardRead"];
const DASH_OPS = ["profiles", "read", "client", "completeLogin"];

export default class Cf5Harness extends WorkerEntrypoint<HarnessEnv> {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.hostname === "mcp.payg.test") return this.env.MCP.fetch(req);
    if (url.hostname === "stub-idp.payg.test") return this.env.IDP_WEB.fetch(req);
    if (url.hostname !== "harness") return this.env.DASHBOARD.fetch(req);
    const q = (k: string) => url.searchParams.get(k) ?? "";
    const arg = url.searchParams.has("arg") ? JSON.parse(q("arg")) : undefined;
    const args = Array.isArray(arg) ? arg : arg === undefined ? [] : [arg];
    const fac = this.env.FACILITATOR as any;
    try {
      switch (url.pathname) {
        case "/renter": {
          const op = q("op");
          if (!RENTER_OPS.includes(op)) return json({ error: "unknown op" }, 400);
          const stub = this.env.RENTER.get(this.env.RENTER.idFromName(q("renter"))) as any;
          return json(await stub[op](...args));
        }
        case "/dash": {
          const op = q("op");
          if (!DASH_OPS.includes(op)) return json({ error: "unknown op" }, 400);
          return json(await (this.env.DASH_API as any)[op](...args));
        }
        case "/op": {
          const kind = q("kind");
          const target = kind === "provider" ? this.env.PROVIDER_INTERNAL : kind === "composite" ? this.env.COMPOSITE : null;
          if (!target) return json({ error: "unknown kind" }, 400);
          return json(await (target as any).testOp(q("tenant"), q("id"), q("op"), arg));
        }
        case "/evidence":
          return json(await fac.evidence(q("tenant")));
      }
    } catch (e) {
      return json({ thrown: String((e as Error)?.message ?? e) }, 500);
    }
    return json({ error: "NOT_FOUND" }, 404);
  }
}
