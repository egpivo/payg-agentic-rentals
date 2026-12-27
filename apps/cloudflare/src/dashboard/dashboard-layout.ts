// Local (Miniflare/workerd) layout of the dashboard (Task 015 CF-5, design §2.1 bindings table). Same
// approach as the role and MCP layouts: plain option objects, no Cloudflare account, no remote bindings,
// no route. The local wrangler file `apps/cloudflare/wrangler/dashboard/payg-dashboard.toml` is rendered
// from the same table (a test keeps them in sync).
//
// | script         | DO classes | bindings                                                                     |
// | payg-dashboard | none       | MCP (RPC, payg-mcp entrypoint DashboardApi), ASSETS (Static Assets), DASHBOARD_SESSION_SECRET |
import { dirname } from "node:path";
import type { BuiltScript } from "../build.ts";
import { LOCAL_MCP_ORIGIN } from "../mcp/mcp-layout.ts";
import { COMPATIBILITY_DATE, COMPATIBILITY_FLAGS } from "../miniflare-options.ts";

export const DASHBOARD_ROLE = {
  durableObjects: {},
  serviceBindings: { MCP: { name: "payg-mcp", entrypoint: "DashboardApi" } },
  /** Workers Static Assets, served only through the Worker (run_worker_first) with exact file names. */
  assets: { binding: "ASSETS", runWorkerFirst: true, htmlHandling: "none" },
  secrets: ["DASHBOARD_SESSION_SECRET"],
  vars: ["DASHBOARD_ORIGIN", "MCP_ORIGIN"],
} as const;

/** The dashboard's public origin locally (dispatched by the test harness; never resolved). */
export const LOCAL_DASHBOARD_ORIGIN = "https://dashboard.payg.test";

export interface DashboardLayoutOptions {
  script: BuiltScript;
  assetsDir: string;
  sessionSecret?: string;
  /** Extra env vars (negative tests: refused live/TestNet settings). */
  env?: Record<string, string>;
  outboundService: (req: Request) => Response | Promise<Response>;
}

export function dashboardWorkers(o: DashboardLayoutOptions): Record<string, unknown>[] {
  return [
    {
      name: o.script.name,
      modules: true,
      scriptPath: o.script.path,
      modulesRoot: dirname(o.script.path),
      compatibilityDate: COMPATIBILITY_DATE,
      compatibilityFlags: COMPATIBILITY_FLAGS,
      outboundService: o.outboundService,
      serviceBindings: DASHBOARD_ROLE.serviceBindings,
      assets: {
        directory: o.assetsDir,
        binding: DASHBOARD_ROLE.assets.binding,
        routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: DASHBOARD_ROLE.assets.runWorkerFirst },
        assetConfig: { html_handling: DASHBOARD_ROLE.assets.htmlHandling },
      },
      bindings: {
        DASHBOARD_ORIGIN: LOCAL_DASHBOARD_ORIGIN,
        MCP_ORIGIN: LOCAL_MCP_ORIGIN,
        ...(o.sessionSecret === undefined ? {} : { DASHBOARD_SESSION_SECRET: o.sessionSecret }),
        ...(o.env ?? {}),
      },
    },
  ];
}
