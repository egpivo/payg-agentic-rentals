// In-process tests of the reservation flow and the provider client against a real provider.
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { deferred } from "../../rental-server/test/helpers.ts";
import { isValidAlgorandAddress, loadConfig, normalizeProviderUrl } from "../src/config.ts";
import { Redactor, stderrLogger } from "../src/log.ts";
import { ProviderClient } from "../src/provider-client.ts";
import { RentalAgent, ToolError } from "../src/reservations.ts";
import { SecretsStore } from "../src/secrets-store.ts";
import { PAYER, type Provider, sharedCatalog, startHttp, startProvider, tempHome } from "./helpers.ts";

let p: Provider;
before(async () => {
  p = await startProvider();
});
after(() => p.close());

type Hook = (input: string, init: RequestInit, forward: () => Promise<Response>) => Promise<Response>;
/** fetch wrapper: counts POST /rentals and lets a test intercept each one (hook per call index). */
function wire(hooks: Hook[] = []) {
  const state = { reservePosts: 0, headers: [] as Record<string, string>[] };
  const f = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const forward = () => fetch(input, init);
    if (init.method === "POST" && url.endsWith("/rentals")) {
      const i = state.reservePosts++;
      state.headers.push({ ...(init.headers as Record<string, string>) });
      if (hooks[i]) return hooks[i](url, init, forward);
    }
    return forward();
  }) as typeof fetch;
  return { f, state };
}
/** The provider commits, the response is lost. */
const lose: Hook = async (_u, _i, forward) => {
  await forward();
  throw new TypeError("fetch failed");
};
/** An intermediary answers instead of the provider (the request may or may not have reached it). */
const intermediary =
  (status: number, body: string, type = "text/html"): Hook =>
  async () =>
    new Response(body, { status, headers: { "content-type": type } });

function agentFor(prov: Provider, home: string, f: typeof fetch = fetch, capability: "readonly" | "reserve" = "reserve") {
  const lines: string[] = [];
  const redactor = new Redactor();
  const log = stderrLogger(redactor, (l) => lines.push(l));
  const store = new SecretsStore(home, prov.url, { onLoad: RentalAgent.registerAll(redactor) });
  const agent = new RentalAgent(new ProviderClient(prov.url, 2000, f), store, { capability, payer: PAYER }, log, redactor);
  return { agent, store, lines, redactor };
}
const toolError = (code: string) => (e: unknown) => e instanceof ToolError && e.code === code;
const RID = "req-0001-alpha";

describe("reservation flow", () => {
  test("lost HTTP response followed by an exact retry: same rental, same credentials, one reservation", async () => {
    const prov = await startProvider();
    try {
      const w = wire([lose]);
      const { agent, store } = agentFor(prov, tempHome(), w.f);
      await assert.rejects(agent.reserve(RID, "dev-scope-01", 300), toolError("RESERVATION_PENDING"));
      assert.equal(prov.rentalCount(), 1);
      const r = await agent.reserve(RID, "dev-scope-01", 300);
      assert.equal(r.replayed, true);
      assert.equal(prov.rentalCount(), 1);
      assert.deepEqual(w.state.headers[0], w.state.headers[1]);
      const d = await store.read();
      assert.equal(d.reservations.length, 1);
      assert.deepEqual([d.reservations[0].status, d.reservations[0].result?.rentalId], ["reserved", r.rentalId]);
      assert.equal((await agent.getRental(r.rentalId)).rentalId, r.rentalId);
    } finally {
      await prov.close();
    }
  });

  test("completed reservation: same requestId returns the same reservation without another request (non-exclusive resource)", async () => {
    const prov = await startProvider({ catalog: sharedCatalog });
    try {
      const home = tempHome();
      const w = wire();
      const first = await agentFor(prov, home, w.f).agent.reserve(RID, "lic-seat-01", 300); // MCP response "lost"
      const restarted = agentFor(prov, home, w.f); // new process
      const again = await restarted.agent.reserve(RID, "lic-seat-01", 300);
      assert.equal(again.rentalId, first.rentalId);
      assert.equal(again.replayed, true);
      assert.equal(prov.rentalCount(), 1); // a duplicate would have succeeded here
      assert.equal(w.state.reservePosts, 1);
      // a genuinely new reservation needs a new requestId
      const other = await restarted.agent.reserve("req-0002-beta", "lic-seat-01", 300);
      assert.notEqual(other.rentalId, first.rentalId);
      assert.equal(prov.rentalCount(), 2);
    } finally {
      await prov.close();
    }
  });

  test("same requestId with different arguments → CONFLICT, nothing sent, credentials unchanged", async () => {
    const prov = await startProvider({ catalog: sharedCatalog });
    try {
      const w = wire();
      const { agent, store } = agentFor(prov, tempHome(), w.f);
      await agent.reserve(RID, "lic-seat-01", 300);
      const before = (await store.read()).reservations[0];
      await assert.rejects(agent.reserve(RID, "lic-seat-01", 600), toolError("CONFLICT"));
      await assert.rejects(agent.reserve(RID, "dev-scope-01", 300), toolError("CONFLICT"));
      assert.equal(w.state.reservePosts, 1);
      assert.deepEqual((await store.read()).reservations, [before]);
    } finally {
      await prov.close();
    }
  });

  test("lost response followed by unexpected 4xx answers: uncertain, credentials kept, then recovered", async () => {
    const prov = await startProvider();
    try {
      const w = wire([
        lose,
        intermediary(403, "<html>Forbidden</html>"),
        intermediary(404, JSON.stringify({ message: "no route" }), "application/json"),
        intermediary(409, JSON.stringify({ error: "SOMETHING_ELSE" }), "application/json"),
        intermediary(409, JSON.stringify({ error: "OCCUPIED" }), "text/plain"),
      ]);
      const { agent, store } = agentFor(prov, tempHome(), w.f);
      for (let i = 0; i < 5; i++) await assert.rejects(agent.reserve(RID, "dev-scope-01", 300), toolError("RESERVATION_PENDING"));
      const recs = (await store.read()).reservations;
      assert.equal(recs.length, 1);
      assert.equal(recs[0].status, "pending");
      const r = await agent.reserve(RID, "dev-scope-01", 300);
      assert.equal(prov.rentalCount(), 1);
      assert.equal(new Set(w.state.headers.map((h) => h["X-Renter-Key"])).size, 1);
      assert.ok(r.rentalId);
    } finally {
      await prov.close();
    }
  });

  test("confirmed reservation followed by a delayed timeout or refusal never regresses", async () => {
    const prov = await startProvider();
    try {
      for (const late of [
        async () => {
          const e = new Error("timeout");
          e.name = "TimeoutError";
          throw e;
        },
        async () => new Response(JSON.stringify({ error: "OCCUPIED" }), { status: 409, headers: { "content-type": "application/json" } }),
      ]) {
        prov.h.db.exec("DELETE FROM rentals");
        const gate = deferred<void>();
        const started = deferred<void>();
        const slow: Hook = async () => {
          started.resolve();
          await gate.promise;
          return late();
        };
        const w = wire([slow]);
        const { agent, store } = agentFor(prov, tempHome(), w.f);
        const delayed = agent.reserve(RID, "dev-scope-01", 300); // call 1: stuck
        await started.promise;
        const ok = await agent.reserve(RID, "dev-scope-01", 300); // call 2: confirmed
        gate.resolve();
        const late1 = await delayed; // the delayed failure resolves to the confirmed reservation
        assert.equal(late1.rentalId, ok.rentalId);
        const rec = (await store.read()).reservations[0];
        assert.deepEqual([rec.status, rec.result?.rentalId], ["reserved", ok.rentalId]);
        assert.equal((await agent.reserve(RID, "dev-scope-01", 300)).rentalId, ok.rentalId);
      }
    } finally {
      await prov.close();
    }
  });

  test("provider-shaped definitive refusal closes the request; the same requestId keeps the refusal", async () => {
    const prov = await startProvider();
    try {
      await agentFor(prov, tempHome()).agent.reserve(RID, "dev-scope-01", 300);
      const w = wire();
      const b = agentFor(prov, tempHome(), w.f);
      await assert.rejects(b.agent.reserve(RID, "dev-scope-01", 300), toolError("OCCUPIED"));
      await assert.rejects(b.agent.reserve(RID, "dev-scope-01", 300), toolError("OCCUPIED"));
      assert.equal(w.state.reservePosts, 1);
      assert.equal((await b.store.read()).reservations[0].status, "rejected");
    } finally {
      await prov.close();
    }
  });

  test("provider A credentials are never sent to provider B", async () => {
    const provA = await startProvider();
    const hitsB: string[] = [];
    const provB = await startHttp((req, res) => {
      hitsB.push(`${req.method} ${req.url} ${req.headers["x-renter-key"] ?? ""}`);
      res.writeHead(500);
      res.end();
    });
    try {
      const home = tempHome();
      const w = wire([lose]);
      await assert.rejects(agentFor(provA, home, w.f).agent.reserve(RID, "dev-scope-01", 300), toolError("RESERVATION_PENDING"));
      const onB = agentFor({ ...provA, url: provB.url }, home);
      await assert.rejects(onB.agent.open(), toolError("PROVIDER_MISMATCH"));
      await assert.rejects(onB.agent.recoverPending(), toolError("PROVIDER_MISMATCH"));
      await assert.rejects(onB.agent.reserve(RID, "dev-scope-01", 300), toolError("PROVIDER_MISMATCH"));
      await assert.rejects(onB.agent.getRental("rnt_x"), toolError("PROVIDER_MISMATCH"));
      assert.deepEqual(hitsB, []);
      // a mismatched client/store pair cannot even be constructed
      assert.throws(
        () =>
          new RentalAgent(
            new ProviderClient(provB.url, 1000),
            new SecretsStore(home, provA.url),
            { capability: "reserve", payer: PAYER },
            stderrLogger(new Redactor(), () => {}),
            new Redactor(),
          ),
      );
    } finally {
      await provB.close();
      await provA.close();
    }
  });

  test("persistence failure prevents reservation submission", async () => {
    const home = tempHome();
    const w = wire();
    const { agent, store } = agentFor(p, home, w.f);
    await store.read();
    chmodSync(home, 0o500);
    try {
      await assert.rejects(agent.reserve(RID, "dev-scope-01", 300), toolError("PERSISTENCE_FAILED"));
    } finally {
      chmodSync(home, 0o700);
    }
    chmodSync(join(home, "secrets.json"), 0o644);
    await assert.rejects(agent.reserve(RID, "dev-scope-01", 300), toolError("PERSISTENCE_FAILED"));
    assert.equal(w.state.reservePosts, 0);
    assert.equal(p.rentalCount(), 0);
  });

  test("read-only capability rejects reservation without touching the store or the provider", async () => {
    const w = wire();
    const home = tempHome();
    const { agent } = agentFor(p, home, w.f, "readonly");
    await assert.rejects(agent.reserve(RID, "dev-scope-01", 300), toolError("READ_ONLY"));
    assert.equal(w.state.reservePosts, 0);
    assert.throws(() => readFileSync(join(home, "secrets.json")));
  });

  test("startup recovery completes a pending request; the same requestId then returns it", async () => {
    const prov = await startProvider();
    try {
      const home = tempHome();
      await assert.rejects(agentFor(prov, home, wire([lose]).f).agent.reserve(RID, "dev-scope-01", 300), toolError("RESERVATION_PENDING"));
      const restarted = agentFor(prov, home);
      assert.deepEqual((await restarted.agent.recoverPending()).reserved, [RID]);
      const r = await restarted.agent.reserve(RID, "dev-scope-01", 300);
      assert.equal(r.replayed, true);
      assert.equal(prov.rentalCount(), 1);
    } finally {
      await prov.close();
    }
  });

  test("CONFLICT from the provider is surfaced and kept; credentials are not regenerated", async () => {
    const prov = await startProvider();
    try {
      const home = tempHome();
      const { agent, store } = agentFor(prov, home, wire([lose]).f);
      await assert.rejects(agent.reserve(RID, "dev-scope-01", 300), toolError("RESERVATION_PENDING"));
      const file = join(home, "secrets.json");
      const d = JSON.parse(readFileSync(file, "utf8"));
      d.reservations[0].renterKey = Buffer.alloc(32, 7).toString("base64url"); // damaged record
      writeFileSync(file, JSON.stringify(d), { mode: 0o600 });
      await assert.rejects(agent.reserve(RID, "dev-scope-01", 300), toolError("CONFLICT"));
      await assert.rejects(agent.reserve(RID, "dev-scope-01", 300), toolError("CONFLICT"));
      const recs = (await store.read()).reservations;
      assert.deepEqual([recs.length, recs[0].status, recs[0].renterKey], [1, "conflict", d.reservations[0].renterKey]);
      assert.equal(prov.rentalCount(), 1);
    } finally {
      await prov.close();
    }
  });

  test("credentials created by another process are redacted once loaded", async () => {
    const prov = await startProvider();
    try {
      const home = tempHome();
      const x = agentFor(prov, home); // "process 1", started first
      await x.agent.open();
      const y = agentFor(prov, home); // "process 2" reserves
      const r = await y.agent.reserve(RID, "dev-scope-01", 300);
      const key = (await y.store.read()).reservations[0].renterKey;
      assert.equal(x.redactor.redact(key), key); // not known yet
      const view = await x.agent.getRental(r.rentalId); // any load registers it
      assert.equal(x.redactor.redact(`k=${key}`), "k=[redacted]");
      assert.ok(!JSON.stringify(view).includes(key));
      assert.ok(!x.lines.join("\n").includes(key));
    } finally {
      await prov.close();
    }
  });
});

describe("provider client", () => {
  test("redirects are never followed, so credentials are not forwarded", async () => {
    const hits: (string | undefined)[] = [];
    const target = await startHttp((req, res) => {
      hits.push(req.headers["x-renter-key"] as string | undefined);
      res.end("{}");
    });
    const redirector = await startHttp((_req, res) => {
      res.writeHead(307, { location: `${target.url}/rentals/x` });
      res.end();
    });
    try {
      const c = new ProviderClient(redirector.url, 2000);
      await assert.rejects(c.getRental("x", "K".repeat(43)), (e: any) => e.code === "REDIRECT_REFUSED" && !e.retryable);
      assert.deepEqual(hits, []);
    } finally {
      await target.close();
      await redirector.close();
    }
  });

  test("timeouts, malformed responses and upstream errors are sanitized", async () => {
    const srv = await startHttp((req, res) => {
      if (req.url === "/resources/slow") return; // never answers
      if (req.url === "/resources/bad") return res.end(JSON.stringify({ resourceId: 1 }));
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("Traceback: internal secret details");
    });
    try {
      const c = new ProviderClient(srv.url, 200);
      await assert.rejects(c.getResource("slow"), (e: any) => e.code === "UPSTREAM_TIMEOUT" && e.retryable);
      await assert.rejects(c.getResource("bad"), (e: any) => e.code === "INVALID_UPSTREAM_RESPONSE");
      await assert.rejects(c.listResources(), (e: any) => e.code === "HTTP_502" && !e.message.includes("secret") && e.retryable);
      await assert.rejects(new ProviderClient("http://127.0.0.1:9", 500).listResources(), (e: any) => e.code === "UPSTREAM_UNAVAILABLE");
    } finally {
      await srv.close();
    }
  });
});

describe("configuration", () => {
  test("HTTPS is required for non-loopback providers", () => {
    assert.equal(normalizeProviderUrl("https://rent.example.com/api/"), "https://rent.example.com/api");
    for (const ok of ["http://127.0.0.1:8402", "http://localhost:8402", "http://[::1]:8402"]) assert.ok(normalizeProviderUrl(ok));
    for (const bad of [
      "http://rent.example.com",
      "http://10.0.0.5",
      "ftp://x",
      "https://u:p@rent.example.com",
      "https://rent.example.com?a=1",
      "nope",
    ]) {
      assert.throws(() => normalizeProviderUrl(bad), Error, bad);
    }
  });

  test("read-only by default; reservation needs explicit capability and a loopback device URL (Task 010.1: mock mode)", () => {
    const home = tempHome();
    const base = { PAYG_PAYMENT_MODE: "mock", PAYG_PROVIDER_URL: "http://127.0.0.1:8402", PAYG_RENTAL_HOME: home };
    assert.equal(loadConfig(base).capability, "readonly");
    assert.equal(loadConfig(base).paymentMode, "mock");
    assert.throws(() => loadConfig({ ...base, PAYG_MCP_CAPABILITY: "reserve" }), /PAYG_DEVICE_URL is required/);
    assert.throws(() => loadConfig({ ...base, PAYG_MCP_CAPABILITY: "all" }));
    const reserve = { ...base, PAYG_MCP_CAPABILITY: "reserve", PAYG_DEVICE_URL: "http://127.0.0.1:8403" };
    assert.equal(loadConfig(reserve).capability, "reserve");
    assert.equal(loadConfig(reserve).payer, null); // set from the ephemeral mock key by main.ts
    assert.throws(() => loadConfig({ ...reserve, PAYG_PAYER_ADDRESS: PAYER }), /PAYG_PAYER_ADDRESS must not be set/);
    assert.throws(() => loadConfig({ ...reserve, PAYG_DEVICE_URL: "https://device.example.com" }), /loopback/);
    assert.throws(() => loadConfig({ ...base, PAYG_RENTAL_HOME: "relative/path" }));
    assert.equal(loadConfig({ ...base, PAYG_MCP_HOME: "/abs/mcp-home" }).home, "/abs/mcp-home");
  });

  test("Algorand address checksum", () => {
    assert.equal(isValidAlgorandAddress(PAYER), true);
    const flipped = PAYER.slice(0, 10) + (PAYER[10] === "A" ? "B" : "A") + PAYER.slice(11);
    assert.equal(isValidAlgorandAddress(flipped), false);
  });
});
