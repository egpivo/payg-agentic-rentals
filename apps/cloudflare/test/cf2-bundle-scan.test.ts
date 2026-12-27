// Task 015 CF-2: what goes into the deployable Worker bundles (design §2.2 scanner rule, §4.2, R-5;
// CF-0 findings F-1/F-2). Builds the four role scripts as a normal (non-test) build and checks:
// - no live, keystore, unlock or `payments/live/*` module, no `payments/index.ts`, no live runtime
//   or Node network guard, no Node entry point or launcher;
// - nothing constructs a payer-side payment coordinator or signer in CF-2 (no payment module other
//   than the mock facilitator's signature check);
// - no import of a socket/HTTP/process/sqlite builtin and no `cloudflare:sockets` (workerd gets only
//   the listed nodejs_compat modules);
// - the test-only routes are compiled out;
// - the Workers sources never read `process.env` and have no module-scope randomness (F-1).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { privateTempDir } from "../../rental-server/test/helpers.ts";
import { type BuiltScript, buildWorkers, REPO_ROOT, SCRIPTS } from "../src/build.ts";

const built: Record<string, BuiltScript> = await buildWorkers({ outDir: privateTempDir("payg-cf2-scan-") });

const FORBIDDEN_INPUTS = [
  /apps\/rental-mcp\/src\/payments\/index\.ts$/,
  /apps\/rental-mcp\/src\/payments\/(keystore|keystore-backend|unlock|live-evidence|coordinator|signer|journal|policy|submitter|provider-submitter)\.ts$/,
  /apps\/rental-mcp\/src\/payments\/live\//,
  /apps\/rental-mcp\/src\/runtime\/(live-runtime|network-guard|mock-runtime|mock-signing|mock-facilitator)\.ts$/,
  /apps\/rental-mcp\/src\/(main|server|protected-file|secrets-store)\.ts$/,
  /apps\/rental-mcp\/src\/cli\//,
  // sql-port-node.ts is bundled (db.ts imports it for openDb) with node:sqlite replaced by a throwing
  // stub; the text check below asserts that no node:sqlite import survives.
  /apps\/rental-server\/src\/(main|launch-providers|check-instances)\.ts$/,
  /apps\/device-sim\/src\/main\.ts$/,
  /apps\/e2e\//,
  /\/test\//,
];
const ALLOWED_PAYMENT_FILES = new Set([
  "apps/rental-mcp/src/payments/algorand.ts",
  "apps/rental-mcp/src/payments/canonical.ts",
  "apps/rental-mcp/src/payments/intent.ts",
]);
const FORBIDDEN_EXTERNALS = /^(node:)?(sqlite|net|http|https|http2|tls|dgram|child_process|cluster|worker_threads)$|^cloudflare:sockets$/;

describe("Task 015 CF-2: Worker bundle scan (non-test build)", () => {
  test("exactly the four role scripts are built (D-4(b))", () => {
    assert.deepEqual(Object.keys(built).sort(), Object.keys(SCRIPTS).sort());
  });

  for (const name of Object.keys(SCRIPTS)) {
    test(`${name}: no live/keystore/unlock/coordinator/launcher module and no forbidden builtin`, () => {
      const b = built[name];
      for (const input of b.inputs)
        for (const re of FORBIDDEN_INPUTS) assert.ok(!re.test(input), `${name} bundles ${input} (matches ${re})`);
      const payments = b.inputs.filter((i) => i.startsWith("apps/rental-mcp/src/payments/"));
      for (const p of payments) assert.ok(ALLOWED_PAYMENT_FILES.has(p), `${name} bundles payment module ${p}`);
      if (name !== "payg-mock-facilitator") assert.deepEqual(payments, [], `${name} needs no payment module`);
      for (const e of b.externals) assert.ok(!FORBIDDEN_EXTERNALS.test(e), `${name} imports ${e}`);
      assert.ok(b.externals.includes("cloudflare:workers"));
    });

    test(`${name}: test-only routes are compiled out; no node:sqlite and no settlement URL literal`, () => {
      const text = readFileSync(built[name].path, "utf8");
      assert.ok(!text.includes("__test/egress"), "egress probe route present in a non-test build");
      assert.ok(!/from\s+["']node:sqlite["']/.test(text), "node:sqlite import present");
      assert.ok(!/https?:\/\/127\.0\.0\.1:84\d\d/.test(text), "a loopback settlement URL literal is present");
    });
  }

  test("Workers sources: no process.env, no module-scope randomness, no payments/index.ts import", () => {
    const dir = join(REPO_ROOT, "apps/cloudflare/src");
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts") && !x.endsWith(".d.ts") && x !== "build.ts")) {
      const src = readFileSync(join(dir, f), "utf8");
      assert.ok(!/process\.env/.test(src), `${f} reads process.env`);
      assert.ok(!/payments\/index\.ts/.test(src), `${f} imports payments/index.ts`);
      assert.ok(!/from\s+["'](cloudflare:sockets|node:net|node:http|node:https)["']/.test(src), `${f} imports a socket/HTTP module`);
      // Module scope: lines without indentation must not call a random/time source.
      for (const line of src.split("\n").filter((l) => /^\S/.test(l)))
        assert.ok(!/randomBytes\(|randomUUID\(|Math\.random\(|setTimeout\(|setInterval\(/.test(line), `${f}: module-scope ${line}`);
    }
  });
});
