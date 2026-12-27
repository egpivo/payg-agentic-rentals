// Test-only harness Worker for the CF-4 tests (Task 015). Never part of a deployable build (bundled only
// by the Miniflare tests). It is the Miniflare entry: it routes the test's "browser" and MCP client by
// host name and exposes the test-build-only debug RPC of the DOs.
// - https://mcp.payg.test/...      -> payg-mcp (OAuth endpoints, /mcp, /mcp/reset)
// - https://stub-idp.payg.test/... -> payg-stub-idp (sign-in page)
// - http://harness/renter?renter=<tenant/profile>&op=...&arg=... -> a RenterDO test op (direct DO binding)
// - http://harness/op?kind=composite|provider|facilitator&tenant=...&id=...&op=... -> CF-3 test ops
// - http://harness/evidence|hold|release?tenant=... -> mock facilitator audit and settle hold (drills)
import { type DurableObjectNamespace, type Fetcher, WorkerEntrypoint } from "cloudflare:workers";

interface HarnessEnv {
  MCP: Fetcher;
  IDP_WEB: Fetcher;
  RENTER: DurableObjectNamespace;
  COMPOSITE: Fetcher;
  PROVIDER_INTERNAL: Fetcher;
  FACILITATOR: Fetcher;
}

const json = (v: unknown, status = 200) => Response.json(v ?? null, { status });
const RENTER_OPS = [
  "dumpTables",
  "alarmState",
  "stats",
  "holdNextSign",
  "releaseSign",
  "setProviderDown",
  "logs",
  "evict",
  "egress",
  "payer",
  "reset",
  "handle",
];

export default class Cf4Harness extends WorkerEntrypoint<HarnessEnv> {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.hostname === "mcp.payg.test") return this.env.MCP.fetch(req);
    if (url.hostname === "stub-idp.payg.test") return this.env.IDP_WEB.fetch(req);
    const q = (k: string) => url.searchParams.get(k) ?? "";
    const arg = url.searchParams.has("arg") ? JSON.parse(q("arg")) : undefined;
    const fac = this.env.FACILITATOR as any;
    try {
      switch (url.pathname) {
        case "/renter": {
          const op = q("op");
          if (!RENTER_OPS.includes(op)) return json({ error: "unknown op" }, 400);
          const stub = this.env.RENTER.get(this.env.RENTER.idFromName(q("renter"))) as any;
          const args = Array.isArray(arg) ? arg : arg === undefined ? [] : [arg];
          return json(await stub[op](...args));
        }
        case "/op": {
          const kind = q("kind");
          if (kind === "facilitator") return json(await fac[q("op")](q("tenant")));
          const target = kind === "provider" ? this.env.PROVIDER_INTERNAL : kind === "composite" ? this.env.COMPOSITE : null;
          if (!target) return json({ error: "unknown kind" }, 400);
          return json(await (target as any).testOp(q("tenant"), q("id"), q("op"), arg));
        }
        case "/evidence":
          return json(await fac.evidence(q("tenant")));
        case "/hold":
          return json(await fac.holdNextSettle(q("tenant"), Number(q("count") || "1")));
        case "/release":
          return json(await fac.releaseSettle(q("tenant")));
      }
    } catch (e) {
      return json({ thrown: String((e as Error)?.message ?? e) }, 500);
    }
    return json({ error: "NOT_FOUND" }, 404);
  }
}
