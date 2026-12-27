// Test-only harness Worker for the CF-3 tests (Task 015). Never part of a deployable build: it is
// bundled only by the Miniflare tests (`buildWorkers({ testBuild: true, extra })`). It stands in for
// the customer-side caller that arrives in CF-4 (RenterDO behind the remote MCP):
// - requests to https://payg.internal/... go through `tenantConfinedFetch(<x-harness-tenant>, ROUTER)`,
//   exactly the wrapper a tenant-aware caller uses (design §2.4 item 4);
// - /evidence?tenant=... reads the mock facilitator audit over RPC;
// - /hold?tenant=...&count=N and /release?tenant=... park and release mock settles (drills);
// - /op?kind=provider|composite|facilitator&tenant=...&id=...&op=...&arg=... calls a test-build-only
//   debug method (dumpTables, alarmState, setDown, reset, probeFetch);
// - /egress?worker=composite triggers the composite script's test-build egress probe;
// - /raw?url=... forwards to the router without the tenant wrapper (router-level checks).
import { type Fetcher, type Stub, WorkerEntrypoint } from "cloudflare:workers";
import { TenantConfinementError, tenantConfinedFetch } from "../../src/identity.ts";
import type MockFacilitator from "../../src/mock-facilitator-worker.ts";

interface HarnessEnv {
  ROUTER: Fetcher;
  COMPOSITE: Fetcher;
  FACILITATOR: Stub<MockFacilitator>;
  PROVIDER_INTERNAL: Fetcher;
}

const json = (v: unknown, status = 200) => Response.json(v ?? null, { status });

export default class Cf3Harness extends WorkerEntrypoint<HarnessEnv> {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.hostname === "payg.internal") {
      const tenant = req.headers.get("x-harness-tenant") ?? "";
      const headers = new Headers(req.headers);
      headers.delete("x-harness-tenant");
      try {
        const confined = tenantConfinedFetch(tenant, (input, init) => this.env.ROUTER.fetch(input, init));
        return await confined(new Request(req, { headers }));
      } catch (e) {
        if (e instanceof TenantConfinementError)
          return Response.json({ error: e.code, message: e.message }, { status: 421, headers: { "x-harness-refused": "1" } });
        throw e;
      }
    }
    const q = (k: string) => url.searchParams.get(k) ?? "";
    const fac = this.env.FACILITATOR as any;
    switch (url.pathname) {
      case "/evidence":
        return json(await fac.evidence(q("tenant")));
      case "/hold":
        return json(await fac.holdNextSettle(q("tenant"), Number(q("count") || "1")));
      case "/release":
        return json(await fac.releaseSettle(q("tenant")));
      case "/op": {
        const kind = q("kind");
        const arg = url.searchParams.has("arg") ? JSON.parse(q("arg")) : undefined;
        try {
          if (kind === "facilitator") return json(await fac[q("op")](q("tenant")));
          const target = kind === "provider" ? this.env.PROVIDER_INTERNAL : kind === "composite" ? this.env.COMPOSITE : null;
          if (!target) return json({ error: "unknown kind" }, 400);
          return json(await (target as any).testOp(q("tenant"), q("id"), q("op"), arg));
        } catch (e) {
          return json({ thrown: String((e as Error)?.message ?? e) }, 500);
        }
      }
      case "/raw":
        return this.env.ROUTER.fetch(new Request(q("url"), req));
      case "/egress":
        if (q("worker") === "composite") return this.env.COMPOSITE.fetch("https://probe.invalid/__test/egress");
        return json({ error: "unknown worker" }, 400);
    }
    return json({ error: "NOT_FOUND" }, 404);
  }
}
