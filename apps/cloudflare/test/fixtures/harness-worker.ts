// Test-only harness Worker (Task 015 CF-2). Never part of a deployable build: it is bundled only by
// the Miniflare tests (`buildWorkers({ testBuild: true, extra })`). It stands in for the callers that
// arrive in later phases (RenterDO in CF-4, CompositeDO in CF-3):
// - requests to https://payg.internal/... go through `tenantConfinedFetch(<x-harness-tenant>, ROUTER)`,
//   exactly the wrapper a tenant-aware caller uses (design §2.4 item 4);
// - /raw?url=... forwards to the router without the wrapper (router-level checks);
// - /egress?worker=... triggers the test-build egress probe of one role script;
// - /evidence?tenant=... reads the mock facilitator audit over RPC;
// - /introspect posts an introspection over the ProviderInternal RPC (secret checks);
// - /sql/cases and /sql/run run the shared SqlPort contract inside a fresh Durable Object per case.
import { DurableObject, type DurableObjectNamespace, type Fetcher, type Stub, WorkerEntrypoint } from "cloudflare:workers";
import { sqlPortContract } from "../../../rental-server/test/sql-port-contract.ts";
import { DoSqlPort } from "../../src/do-sql-port.ts";
import { TenantConfinementError, tenantConfinedFetch } from "../../src/identity.ts";
import type MockFacilitator from "../../src/mock-facilitator-worker.ts";
import type { ProviderInternal } from "../../src/provider-worker.ts";
import { collected, resetCollected } from "./node-test-shim.ts";

interface HarnessEnv {
  ROUTER: Fetcher;
  PROVIDER: Fetcher;
  DEVICE: Fetcher;
  FACILITATOR: Stub<MockFacilitator>;
  PROVIDER_INTERNAL: Stub<ProviderInternal>;
  SQL_CONTRACT: DurableObjectNamespace<SqlContractDO>;
}

const CONTRACT_NAME = "DoSqlPort (Durable Object SQLite, workerd)";

function contractCases(open: () => DoSqlPort) {
  resetCollected();
  sqlPortContract(CONTRACT_NAME, open);
  return collected();
}

export class SqlContractDO extends DurableObject<HarnessEnv> {
  async run(index: number): Promise<{ ok: boolean; name: string; error?: string }> {
    const c = contractCases(() => new DoSqlPort(this.ctx.storage))[index];
    if (!c) return { ok: false, name: "", error: `no contract case ${index}` };
    try {
      await c.fn();
      return { ok: true, name: c.name };
    } catch (e) {
      return { ok: false, name: c.name, error: String((e as Error)?.stack ?? e) };
    }
  }
}

export default class Harness extends WorkerEntrypoint<HarnessEnv> {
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
    switch (url.pathname) {
      case "/raw":
        return this.env.ROUTER.fetch(new Request(url.searchParams.get("url") ?? "", req));
      case "/egress": {
        const w = url.searchParams.get("worker");
        const target = w === "router" ? this.env.ROUTER : w === "provider" ? this.env.PROVIDER : w === "device" ? this.env.DEVICE : null;
        if (target) return target.fetch("https://probe.invalid/__test/egress");
        if (w === "facilitator") return (this.env.FACILITATOR as unknown as Fetcher).fetch("https://probe.invalid/__test/egress");
        return Response.json({ error: "unknown worker" }, { status: 400 });
      }
      case "/evidence":
        return Response.json(await this.env.FACILITATOR.evidence(url.searchParams.get("tenant") ?? ""));
      case "/introspect": {
        const b = (await req.json()) as { tenant: string; id: string; secret: string; token: string; resourceId: string };
        return Response.json(await this.env.PROVIDER_INTERNAL.introspect(b.tenant, b.id, b.secret, b.token, b.resourceId));
      }
      case "/sql/cases":
        return Response.json(
          contractCases(() => {
            throw new Error("listing only");
          }).map((c) => c.name),
        );
      case "/sql/run": {
        const index = Number(url.searchParams.get("index"));
        const ns = this.env.SQL_CONTRACT;
        return Response.json(await ns.get(ns.idFromName(`case-${index}-${url.searchParams.get("nonce")}`)).run(index));
      }
    }
    return Response.json({ error: "NOT_FOUND" }, { status: 404 });
  }
}
