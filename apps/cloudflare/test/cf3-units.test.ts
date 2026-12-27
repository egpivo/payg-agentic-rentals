// Task 015 CF-3: Node unit tests for the composite topology mapping, the per-instance composite keys
// and the second-port version table of DoSqlPort (two stores in one CompositeDO).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { compositeConfigSchema } from "../../composite-provider/src/config.ts";
import { DoSqlPort } from "../src/do-sql-port.ts";
import { parseCanonical, tenantOf } from "../src/identity.ts";
import { compositeKeys } from "../src/secrets.ts";
import { COMPOSITES, compositeInstanceFor, hasDevice, instanceKind } from "../src/topology.ts";

const TA = tenantOf("https://stub-idp.payg.test/", "alice");
const TB = tenantOf("https://stub-idp.payg.test/", "bob");

describe("Task 015 CF-3: bundled composite topology", () => {
  test("the D2 composites are bundled; ids resolve to the right role script", () => {
    assert.deepEqual([...COMPOSITES.keys()].sort(), ["event-production", "media-campaign"]);
    assert.equal(instanceKind("media-campaign"), "composite");
    assert.equal(instanceKind("event-production"), "composite");
    assert.equal(instanceKind("venue-provider"), "primitive");
    assert.equal(instanceKind("nope"), undefined);
    assert.equal(hasDevice("media-campaign"), false, "a composite has no device script: its access gateway is on /p/");
  });

  test("per-tenant config: every URL is that tenant's canonical URL, components keep their roles and resources", () => {
    const a = compositeInstanceFor(TA, "media-campaign", "x".repeat(32));
    const { introspectSecret: _i, source: _s, secretsKeyFile: _k, ...file } = a;
    compositeConfigSchema.parse(file); // still a valid composite config (same schema as Node)
    assert.equal(a.publicUrl, `https://payg.internal/t/${TA}/p/media-campaign`);
    const comps = a.resources[0].components;
    assert.deepEqual(
      comps.map((c) => [c.role, parseCanonical(c.providerUrl)?.id, parseCanonical(c.accessUrl)?.role, c.resourceId]),
      [
        ["event", "event-production", "p", "event-package-01"],
        ["ads", "ads-provider", "d", "ad-slot-01"],
      ],
    );
    const b = compositeInstanceFor(TB, "event-production", "y".repeat(32));
    for (const c of b.resources[0].components) {
      assert.equal(parseCanonical(c.providerUrl)?.tenant, TB);
      assert.equal(parseCanonical(c.accessUrl)?.tenant, TB);
    }
    assert.ok(!JSON.stringify(a).includes("127.0.0.1"), "no loopback URL survives");
  });
});

describe("Task 015 CF-3: composite keys from the one Worker secret", () => {
  test("per-instance, deterministic, different per name and per purpose; refuses a short secret", () => {
    const s = "s".repeat(32);
    const k1 = compositeKeys(s, `${TA}/media-campaign`);
    const k2 = compositeKeys(s, `${TB}/media-campaign`);
    assert.equal(k1.sealKey.length, 32);
    assert.deepEqual(compositeKeys(s, `${TA}/media-campaign`).sealKey, k1.sealKey);
    assert.notDeepEqual(k1.sealKey, k2.sealKey);
    assert.notEqual(k1.introspectSecret, Buffer.from(k1.sealKey).toString("base64url"));
    assert.throws(() => compositeKeys("short", "x"), /COMPOSITE_SEAL_SECRET/);
  });
});

describe("Task 015 CF-3: DoSqlPort schemaTable (two stores in one DO)", () => {
  const fake = () => {
    const seen: string[] = [];
    const cursor = { toArray: () => [], one: () => ({ n: 0 }) };
    return {
      seen,
      storage: {
        sql: {
          exec: (sql: string) => {
            seen.push(sql);
            return cursor;
          },
        },
        transactionSync: (fn: () => unknown) => fn(),
      } as any,
    };
  };
  test("rewrites the whole identifier _schema only, and only for that port", () => {
    const f = fake();
    const port = new DoSqlPort(f.storage, { schemaTable: "_schema_orchestration" });
    port.exec("CREATE TABLE IF NOT EXISTS _schema (version INTEGER NOT NULL)");
    port.prepare("SELECT version FROM _schema").all();
    port.prepare("SELECT x FROM _schema_other, my_schema, _schemas").all();
    assert.deepEqual(f.seen.slice(0, 2), [
      "CREATE TABLE IF NOT EXISTS _schema_orchestration (version INTEGER NOT NULL)",
      "SELECT version FROM _schema_orchestration",
    ]);
    assert.equal(f.seen[2], "SELECT x FROM _schema_other, my_schema, _schemas");
    const g = fake();
    new DoSqlPort(g.storage).exec("SELECT version FROM _schema");
    assert.deepEqual(g.seen, ["SELECT version FROM _schema"]);
    assert.throws(() => new DoSqlPort(g.storage, { schemaTable: "x; DROP TABLE rentals" }), /invalid schemaTable/);
  });
});

describe("Task 015 CF-3: bundled-composites.json is generated and URL-free", () => {
  test("the committed file is exactly the generator's output (regenerate: node --import tsx apps/cloudflare/src/generate.ts --write)", async () => {
    const { readFileSync } = await import("node:fs");
    const { BUNDLED_COMPOSITES_FILE, renderBundledComposites } = await import("../src/generate.ts");
    const text = readFileSync(BUNDLED_COMPOSITES_FILE, "utf8");
    assert.equal(text, renderBundledComposites());
    assert.ok(!/https?:\/\//.test(text), "no URL in the bundled topology (design §2.4 item 2)");
  });
});
