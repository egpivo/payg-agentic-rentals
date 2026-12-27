// Task 015 CF-3: the local wrangler files (apps/cloudflare/wrangler/*.toml) are exactly what
// src/wrangler-config.ts renders from the Miniflare layout table, so the files used for
// `wrangler dev --local` and the layout the tests run cannot drift. They contain no account, route
// or public URL and no secret value (design §2.2, §2.3).
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { SCRIPTS } from "../src/build.ts";
import { ROLES } from "../src/miniflare-options.ts";
import { renderWranglerToml, WRANGLER_DIR, wranglerFile } from "../src/wrangler-config.ts";

describe("Task 015 CF-3: wrangler files for local dev", () => {
  test("one file per role script, nothing else", () => {
    assert.deepEqual(Object.keys(ROLES).sort(), Object.keys(SCRIPTS).sort());
    const files = readdirSync(WRANGLER_DIR)
      .filter((f) => f.endsWith(".toml"))
      .sort();
    assert.deepEqual(
      files,
      Object.keys(ROLES)
        .map((n) => `${n}.toml`)
        .sort(),
    );
  });

  for (const name of Object.keys(ROLES)) {
    test(`${name}.toml is the rendered layout (regenerate with: node --import tsx apps/cloudflare/src/generate.ts --write)`, () => {
      assert.ok(existsSync(wranglerFile(name)));
      assert.equal(readFileSync(wranglerFile(name), "utf8"), renderWranglerToml(name));
    });

    test(`${name}.toml: no account, no route, no public URL, no secret value, test routes compiled out`, () => {
      const text = readFileSync(wranglerFile(name), "utf8");
      const lines = text.split("\n").filter((l) => !l.startsWith("#"));
      const body = lines.join("\n");
      assert.ok(!/^\s*(account_id|route|routes|custom_domain|zone_id|zone_name)\s*=/m.test(body), "account or route setting");
      assert.ok(/^workers_dev = false$/m.test(body));
      assert.ok(/^preview_urls = false$/m.test(body));
      assert.ok(/^__PAYG_TEST_BUILD__ = "false"$/m.test(body));
      assert.ok(!/^\[vars\]/m.test(body) && !/^\[\[(kv_namespaces|d1_databases|r2_buckets)\]\]/m.test(body), "no vars or remote storage");
      for (const s of ROLES[name].secrets) assert.ok(!new RegExp(`^${s}\\s*=`, "m").test(body), `${s} must not have a value here`);
      assert.ok(!/remote\s*=\s*true/.test(body), "no remote bindings");
    });
  }
});
