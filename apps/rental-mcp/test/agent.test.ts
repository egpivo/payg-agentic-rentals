// In-process tests of the reservation flow and the provider client against a real provider.
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { isValidAlgorandAddress, loadConfig, normalizeProviderUrl } from "../src/config.ts";
import { Redactor, stderrLogger } from "../src/log.ts";
import { ProviderClient } from "../src/provider-client.ts";
import { RentalAgent, ToolError } from "../src/reservations.ts";
import { SecretsStore } from "../src/secrets-store.ts";
import { PAYER, type Provider, startHttp, startProvider, tempHome } from "./helpers.ts";

let p: Provider;
before(async () => {
  p = await startProvider();
});
after(() => p.close());

/** fetch wrapper: counts POST /rentals and can lose the response after the provider handled it. */
function wire(opts: { loseNext?: number } = {}) {
  const state = { reservePosts: 0, lose: opts.loseNext ?? 0, headers: [] as Record<string, string>[] };
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await fetch(input, init);
    if (init?.method === "POST" && String(input).endsWith("/rentals")) {
      state.reservePosts++;
      state.headers.push({ ...(init.headers as Record<string, string>) });
      if (state.lose > 0) {
        state.lose--;
        throw new TypeError("fetch failed"); // response lost after commit
      }
    }
    return res;
  }) as typeof fetch;
  return { f, state };
}

function agentFor(prov: Provider, home: string, f: typeof fetch = fetch, capability: "readonly" | "reserve" = "reserve") {
  const lines: string[] = [];
  const redactor = new Redactor();
  const log = stderrLogger(redactor, (l) => lines.push(l));
  const store = new SecretsStore(home);
  const agent = new RentalAgent(new ProviderClient(prov.url, 2000, f), store, { capability, payer: PAYER }, log, redactor);
  return { agent, store, lines };
}

const toolError = (code: string) => (e: unknown) => e instanceof ToolError && e.code === code;

describe("reservation flow", () => {
  test("lost HTTP response followed by an exact retry: same rental, same credentials, one reservation", async () => {
    const prov = await startProvider();
    try {
      const w = wire({ loseNext: 1 });
      const { agent, store } = agentFor(prov, tempHome(), w.f);
      await assert.rejects(agent.reserve("dev-scope-01", 300), toolError("RESERVATION_PENDING"));
      assert.equal(prov.rentalCount(), 1); // provider committed it
      const r = await agent.reserve("dev-scope-01", 300);
      assert.equal(r.recovered, true);
      assert.equal(r.duplicateOf, r.rentalId);
      assert.equal(prov.rentalCount(), 1);
      assert.equal(w.state.reservePosts, 2);
      assert.deepEqual(w.state.headers[0], w.state.headers[1]); // identical credentials
      const d = await store.read();
      assert.equal(d.reservations.length, 1);
      assert.deepEqual([d.reservations[0].status, d.reservations[0].rentalId, d.reservations[0].delivered], ["reserved", r.rentalId, true]);
      assert.equal((await agent.getRental(r.rentalId)).rentalId, r.rentalId);
    } finally {
      await prov.close();
    }
  });

  test("persistence failure prevents reservation submission", async () => {
    const home = tempHome();
    const w = wire();
    const { agent, store } = agentFor(p, home, w.f);
    await store.read();
    chmodSync(home, 0o500);
    try {
      await assert.rejects(agent.reserve("dev-scope-01", 300), toolError("PERSISTENCE_FAILED"));
    } finally {
      chmodSync(home, 0o700);
    }
    assert.equal(w.state.reservePosts, 0);
    // insecure file permissions: also refused before sending
    chmodSync(join(home, "secrets.json"), 0o644);
    await assert.rejects(agent.reserve("dev-scope-01", 300), toolError("PERSISTENCE_FAILED"));
    assert.equal(w.state.reservePosts, 0);
    assert.equal(p.rentalCount(), 0);
  });

  test("read-only capability rejects reservation without touching the store or the provider", async () => {
    const w = wire();
    const home = tempHome();
    const { agent } = agentFor(p, home, w.f, "readonly");
    await assert.rejects(agent.reserve("dev-scope-01", 300), toolError("READ_ONLY"));
    assert.equal(w.state.reservePosts, 0);
    assert.throws(() => readFileSync(join(home, "secrets.json")));
  });

  test("definitive refusal (OCCUPIED) closes the record; credentials of a pending record are never regenerated", async () => {
    const prov = await startProvider();
    try {
      const home = tempHome();
      const a = agentFor(prov, home);
      const first = await a.agent.reserve("dev-scope-01", 300);
      // a second agent (other home) is refused: the record becomes "rejected"
      const b = agentFor(prov, tempHome());
      await assert.rejects(b.agent.reserve("dev-scope-01", 300), toolError("OCCUPIED"));
      assert.equal((await b.store.read()).reservations[0].status, "rejected");
      // provider unreachable: the record stays pending and keeps its credentials across retries
      const down = agentFor({ ...prov, url: "http://127.0.0.1:9" }, tempHome());
      await assert.rejects(down.agent.reserve("dev-scope-01", 300), toolError("RESERVATION_PENDING"));
      const k1 = (await down.store.read()).reservations[0];
      await assert.rejects(down.agent.reserve("dev-scope-01", 300), toolError("RESERVATION_PENDING"));
      const recs = (await down.store.read()).reservations;
      assert.equal(recs.length, 1);
      assert.deepEqual([recs[0].renterKey, recs[0].idempotencyKey], [k1.renterKey, k1.idempotencyKey]);
      assert.ok(first.rentalId);
    } finally {
      await prov.close();
    }
  });

  test("CONFLICT (credentials no longer match the committed request) is surfaced, not papered over", async () => {
    const prov = await startProvider();
    try {
      const home = tempHome();
      const w = wire({ loseNext: 1 });
      const { agent, store } = agentFor(prov, home, w.f);
      await assert.rejects(agent.reserve("dev-scope-01", 300), toolError("RESERVATION_PENDING"));
      // simulate a damaged record: same idempotencyKey, different renterKey
      const file = join(home, "secrets.json");
      const d = JSON.parse(readFileSync(file, "utf8"));
      d.reservations[0].renterKey = Buffer.alloc(32, 7).toString("base64url");
      writeFileSync(file, JSON.stringify(d), { mode: 0o600 });
      await assert.rejects(agent.reserve("dev-scope-01", 300), toolError("CONFLICT"));
      const recs = (await store.read()).reservations;
      assert.equal(recs.length, 1);
      assert.equal(recs[0].status, "conflict");
      assert.equal(prov.rentalCount(), 1);
    } finally {
      await prov.close();
    }
  });

  test("startup recovery completes a pending reservation; the next identical call returns it once", async () => {
    const prov = await startProvider();
    try {
      const home = tempHome();
      const w = wire({ loseNext: 1 });
      await assert.rejects(agentFor(prov, home, w.f).agent.reserve("dev-scope-01", 300), toolError("RESERVATION_PENDING"));
      const restarted = agentFor(prov, home); // new process
      const rep = await restarted.agent.recoverPending();
      assert.equal(rep.recovered.length, 1);
      const rec = (await restarted.store.read()).reservations[0];
      assert.deepEqual([rec.status, rec.delivered], ["reserved", false]);
      const r = await restarted.agent.reserve("dev-scope-01", 300);
      assert.equal(r.recovered, true);
      assert.equal(r.rentalId, rec.rentalId);
      assert.equal((await restarted.store.read()).reservations[0].delivered, true);
      assert.equal(prov.rentalCount(), 1);
    } finally {
      await prov.close();
    }
  });

  test("get_rental: only rentals this MCP reserved; renterKey never in logs or errors", async () => {
    const prov = await startProvider();
    try {
      const { agent, store, lines } = agentFor(prov, tempHome());
      const r = await agent.reserve("dev-scope-01", 300);
      await assert.rejects(agent.getRental("rnt_other"), toolError("NO_CREDENTIAL"));
      const view = await agent.getRental(r.rentalId);
      const key = (await store.read()).reservations[0].renterKey;
      assert.ok(!JSON.stringify(view).includes(key));
      assert.ok(!lines.join("\n").includes(key));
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

  test("read-only by default; reservation needs explicit capability and a valid payer", () => {
    const home = tempHome();
    const base = { PAYG_PROVIDER_URL: "https://rent.example.com", PAYG_RENTAL_HOME: home };
    assert.equal(loadConfig(base).capability, "readonly");
    assert.throws(() => loadConfig({ ...base, PAYG_MCP_CAPABILITY: "reserve" }));
    assert.throws(() => loadConfig({ ...base, PAYG_MCP_CAPABILITY: "all" }));
    assert.equal(loadConfig({ ...base, PAYG_MCP_CAPABILITY: "reserve", PAYG_PAYER_ADDRESS: PAYER }).capability, "reserve");
    assert.throws(() => loadConfig({ ...base, PAYG_RENTAL_HOME: "relative/path" }));
  });

  test("Algorand address checksum", () => {
    assert.equal(isValidAlgorandAddress(PAYER), true);
    const flipped = PAYER.slice(0, 10) + (PAYER[10] === "A" ? "B" : "A") + PAYER.slice(11);
    assert.equal(isValidAlgorandAddress(flipped), false);
  });
});
