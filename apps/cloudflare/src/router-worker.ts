// payg-router (Task 015 CF-2/CF-3, design §2.1 and §2.4 item 3): no DOs, no public route. Accepts
// only https://payg.internal/t/<tenant>/{p|d}/<id>/<path>, checks that <id> exists in the bundled
// topology (a primitive or a composite for /p/, a primitive with a device for /d/), requires
// X-Payg-Tenant equal to the URL tenant (set only by the caller's tenant-confined fetch), refuses
// `/internal/*` (introspection is RPC only), and forwards to the role script, which addresses the
// DO `<tenant>/<id>`. Anything else is 404. CF-3: `/p/<compositeId>` goes to payg-composite, so a
// caller (the MCP later, or a parent composite) uses the same URL shape for a primitive and a
// composite and cannot tell them apart.
import { type Fetcher, WorkerEntrypoint } from "cloudflare:workers";
import { egressProbe } from "./egress-probe.ts";
import { installFetchGuard } from "./fetch-guard.ts";
import { parseCanonical, TENANT_HEADER } from "./identity.ts";
import { isInternalPath, notFound } from "./paths.ts";
import { hasDevice, instanceKind } from "./topology.ts";

installFetchGuard();

export interface RouterEnv {
  PROVIDER: Fetcher;
  DEVICE: Fetcher;
  COMPOSITE: Fetcher;
}

export default class Router extends WorkerEntrypoint<RouterEnv> {
  async fetch(req: Request): Promise<Response> {
    const probe = await egressProbe(req);
    if (probe) return probe;
    const t = parseCanonical(req.url);
    if (!t || isInternalPath(t.rest)) return notFound();
    const kind = instanceKind(t.id);
    if (t.role === "p" ? !kind : !hasDevice(t.id)) return notFound();
    if (req.headers.get(TENANT_HEADER) !== t.tenant) return Response.json({ error: "TENANT_HEADER_MISMATCH" }, { status: 403 });
    if (t.role === "d") return this.env.DEVICE.fetch(req);
    return (kind === "composite" ? this.env.COMPOSITE : this.env.PROVIDER).fetch(req);
  }
}
