// Task 015 CF-4 exit criteria "scopes/profiles tests" and "full MOCK lifecycle through remote MCP"
// (design §3.1, §3.2, §5.1 "MCP", §5.2; D-6(a), D-7(a)). Local Miniflare only, MOCK only.
//   MCP SDK client --Streamable HTTP + OAuth (DCR, PKCE, consent with the profile choice, stub IdP)-->
//   payg-mcp -> McpSessionDO (transport only) -RPC-> RenterDO <tenant>/<profile> (McpServer, coordinator)
//   -> tenantConfinedFetch -> payg-router -> Composite A -> ... (the CF-3 D2 tree)
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import topo from "../../../config/demo/d2-topology.json" with { type: "json" };
import { until } from "./fixtures/cf3-harness.ts";
import {
  Browser,
  type Cf4,
  connect,
  MCP,
  type McpSession,
  REDIRECT_URI,
  startCf4,
  TestOAuthProvider,
  tenantFor,
} from "./fixtures/cf4-harness.ts";

const cust = topo.customer;
const READ_TOOLS = [
  "get_composition",
  "get_payment_evidence",
  "get_policy",
  "get_rental",
  "get_resource",
  "list_rentals",
  "list_resources",
];
const WRITE_TOOLS = ["activate_rental", "operate_device", "release_rental", "reserve_resource"];

let cf: Cf4;
before(async () => {
  cf = await startCf4();
});
after(async () => {
  await cf?.close();
});

async function rawMcp(token: string | null, body: unknown, headers: Record<string, string> = {}) {
  return cf.fetch(`${MCP}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

const INIT = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
};

describe("Task 015 CF-4: OAuth on payg-mcp (local, stub IdP)", () => {
  test("unauthenticated /mcp: 401 with a Bearer challenge naming the protected resource metadata and rentals:read", async () => {
    const r = await rawMcp(null, INIT);
    assert.equal(r.status, 401);
    const www = r.headers.get("www-authenticate") ?? "";
    assert.match(www, /^Bearer /);
    assert.match(www, /resource_metadata="https:\/\/mcp\.payg\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
    assert.match(www, /scope="rentals:read"/);
  });

  test("metadata: RFC 9728 resource and RFC 8414 server; DCR and PKCE S256 advertised; no live scope exists", async () => {
    const prm = (await (await cf.fetch(`${MCP}/.well-known/oauth-protected-resource/mcp`)).json()) as any;
    assert.equal(prm.resource, `${MCP}/mcp`);
    assert.deepEqual(prm.authorization_servers, [MCP]);
    const as = (await (await cf.fetch(`${MCP}/.well-known/oauth-authorization-server`)).json()) as any;
    assert.equal(as.issuer, MCP);
    assert.equal(as.registration_endpoint, `${MCP}/oauth/register`);
    assert.ok(as.code_challenge_methods_supported.includes("S256"));
    assert.deepEqual([...as.scopes_supported].sort(), ["rentals:read", "rentals:reserve"]);
    assert.ok(!JSON.stringify(as).includes("live"), "no payments:live scope (design §3.2)");
  });

  test("an invalid bearer token is refused before any DO is reached", async () => {
    const r = await rawMcp("not-a-token", INIT);
    assert.equal(r.status, 401);
  });

  test("the user can deny consent: the client gets access_denied and no token", async () => {
    const q = new TestOAuthProvider();
    const t = new StreamableHTTPClientTransport(new URL(`${MCP}/mcp`), { authProvider: q, fetch: cf.fetch as any });
    await assert.rejects(new Client({ name: "x", version: "0" }).connect(t));
    const back = await new Browser(cf).authorize(q.authUrl!.toString(), "carol", "demo", "deny");
    assert.equal(`${back.origin}${back.pathname}`, REDIRECT_URI);
    assert.equal(back.searchParams.get("error"), "access_denied");
    assert.equal(back.searchParams.get("code"), null);
  });
});

describe("Task 015 CF-4: profiles and scopes (D-7(a): one /mcp endpoint, renter identity per (tenant, profile))", () => {
  let demo: McpSession;
  let ro: McpSession;
  let rentalId = "";

  test("demo profile (rentals:read + rentals:reserve): read and lifecycle tools", async () => {
    demo = await connect(cf, "alice", "demo");
    assert.deepEqual(await demo.tools(), [...READ_TOOLS, ...WRITE_TOOLS].sort());
    assert.deepEqual(demo.provider.saved?.scope?.split(" ").sort(), ["rentals:read", "rentals:reserve"]);
  });

  test("readonly profile (rentals:read): write tools do not exist in the session, and calling one is refused", async () => {
    ro = await connect(cf, "alice", "readonly");
    assert.deepEqual(ro.provider.saved?.scope, "rentals:read");
    assert.deepEqual(await ro.tools(), READ_TOOLS);
    const r = await ro.call("reserve_resource", { requestId: "cf4-ro-0001", resourceId: cust.resourceId, durationSec: cust.durationSec });
    assert.equal(r.ok, false);
    assert.equal(r.code, "READ_ONLY");
    assert.equal(r.mode, "MOCK");
    const pol = await ro.call("get_policy");
    assert.equal(pol.ok, true, JSON.stringify(pol));
    assert.equal(pol.data.limits, null, "a readonly renter has no spending policy (and no key)");
    const stats = await cf.renter(`${tenantFor("alice")}/readonly`, "stats");
    assert.equal(stats.coordinatorsBuilt, 0, "no payment runtime for a readonly renter");
    assert.equal(stats.payer, null);
  });

  test("full MOCK lifecycle through the remote MCP: reserve -> activate -> operate -> release", async () => {
    const r = await demo.call("reserve_resource", {
      requestId: "cf4-life-0001",
      resourceId: cust.resourceId,
      durationSec: cust.durationSec,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.mode, "MOCK");
    assert.equal(r.data.state, "HELD");
    rentalId = r.data.rentalId;
    const a = await demo.call("activate_rental", { rentalId });
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.equal(a.data.state, "ACTIVE");
    assert.equal(a.data.accessToken, "stored_locally", "the access token never leaves the RenterDO");
    for (const op of cust.operations) {
      const o = await demo.call("operate_device", { rentalId, operation: op });
      assert.equal(o.ok, true, `${op}: ${JSON.stringify(o)}`);
    }
    const ev = await demo.call("get_payment_evidence", { rentalId });
    assert.equal(ev.ok, true, JSON.stringify(ev));
    assert.match(JSON.stringify(ev.data), /mock/i);
    const rel = await demo.call("release_rental", { rentalId });
    assert.equal(rel.ok, true, JSON.stringify(rel));
    assert.equal(rel.data.state, "ENDED");
    const after = await demo.call("operate_device", { rentalId, operation: cust.operations[0] });
    assert.equal(after.ok, false, "no access after release");
    const fac = await cf.evidence(tenantFor("alice"));
    assert.equal(fac.mode, "mock");
    assert.equal(fac.settlements.length, 6, "customer->A plus the five component payments, all MOCK");
    assert.deepEqual(cf.outbound, [], "nothing left workerd");
  });

  test("profiles are separate renter identities: the readonly renter does not see the demo renter's rentals", async () => {
    const mine = await demo.call("list_rentals");
    assert.equal(mine.ok, true, JSON.stringify(mine));
    assert.ok(JSON.stringify(mine.data).includes(rentalId));
    const theirs = await ro.call("list_rentals");
    assert.equal(theirs.ok, true, JSON.stringify(theirs));
    assert.ok(!JSON.stringify(theirs.data).includes(rentalId));
    const g = await ro.call("get_rental", { rentalId });
    assert.equal(g.ok, false);
    assert.equal(g.code, "NO_CREDENTIAL");
  });

  test("the session is bound to its renter: another renter's token with this session id is refused", async () => {
    const bob = await connect(cf, "bob", "demo");
    const sid = demo.transport.sessionId!;
    assert.match(sid, /^[0-9a-f]{64}$/);
    const r = await rawMcp(bob.provider.saved!.access_token, { jsonrpc: "2.0", id: 9, method: "tools/list" }, { "mcp-session-id": sid });
    assert.equal(r.status, 403);
    assert.match(await r.text(), /SESSION_RENTER_MISMATCH/);
    const unknown = await rawMcp(
      bob.provider.saved!.access_token,
      { jsonrpc: "2.0", id: 9, method: "tools/list" },
      { "mcp-session-id": "0".repeat(64) },
    );
    assert.equal(unknown.status, 404, "an unknown session id is not found (re-initialize)");
    const bad = await rawMcp(
      bob.provider.saved!.access_token,
      { jsonrpc: "2.0", id: 9, method: "tools/list" },
      { "mcp-session-id": "../x" },
    );
    assert.equal(bad.status, 404);
    await bob.close();
  });

  test("the renter identity comes only from the grant: forged x-payg-* headers are ignored", async () => {
    const bobRenter = `${tenantFor("bob")}/demo`;
    const r = await rawMcp(
      demo.provider.saved!.access_token,
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "list_rentals", arguments: {} } },
      {
        "mcp-session-id": demo.transport.sessionId!,
        "x-payg-renter": bobRenter,
        "x-payg-capability": "reserve",
        "x-payg-session": "f".repeat(64),
      },
    );
    assert.equal(r.status, 200);
    const body = (await r.json()) as any;
    assert.ok(body.result.content[0].text.includes(rentalId), "still alice's renter");
  });

  test("GET /mcp offers no standalone event stream (405); DELETE ends the session", async () => {
    const g = await cf.fetch(`${MCP}/mcp`, {
      headers: { authorization: `Bearer ${ro.provider.saved!.access_token}`, accept: "text/event-stream" },
    });
    assert.equal(g.status, 405);
    const sid = ro.transport.sessionId!;
    const d = await cf.fetch(`${MCP}/mcp`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${ro.provider.saved!.access_token}`, "mcp-session-id": sid },
    });
    assert.equal(d.status, 200);
    const again = await rawMcp(ro.provider.saved!.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-session-id": sid });
    assert.equal(again.status, 404);
  });

  test("scopes are checked per call: a refreshed token with fewer scopes shrinks the tool list, notifies list_changed and refuses write tools", async () => {
    let changed = 0;
    demo.client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      changed++;
    });
    const tok = demo.provider.saved!;
    const res = await cf.fetch(`${MCP}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tok.refresh_token!,
        client_id: (demo.provider.info as any).client_id,
        scope: "rentals:read",
      }).toString(),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const narrowed = (await res.json()) as any;
    assert.equal(narrowed.scope, "rentals:read");
    demo.provider.saved = narrowed;
    assert.deepEqual(await demo.tools(), READ_TOOLS, "the next tools/list is built from the narrowed scopes");
    await until("list_changed notification", () => changed > 0, 5_000, 20);
    const w = await demo.call("reserve_resource", {
      requestId: "cf4-life-0002",
      resourceId: cust.resourceId,
      durationSec: cust.durationSec,
    });
    assert.equal(w.code, "READ_ONLY");
    const mine = await demo.call("list_rentals");
    assert.ok(JSON.stringify(mine.data).includes(rentalId), "same renter identity (demo profile), read access only");
    await demo.close();
    await ro.close();
  });
});
