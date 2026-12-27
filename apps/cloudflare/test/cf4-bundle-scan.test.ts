// Task 015 CF-4: what goes into the deployable payg-mcp bundle (design §2.2 scanner rule, §3.6 condition
// 1(b), §4.2; CF-0 findings F-1/F-2). Normal (non-test) build:
// - the payment core is bundled UNCHANGED, but only the MOCK-path modules: no payments/index.ts, no
//   keystore, keystore-backend, unlock, live-evidence or payments/live/*, no live runtime, Node network
//   guard, Node mock runtime, file-based protected-file.ts, CLI journal tools or Node entry point;
// - exactly one place constructs a PaymentCoordinator and a GuardedSigner (the hosted runtime, built
//   only by the RenterDO); the session DO is transport only;
// - no socket/HTTP/sqlite builtin, no `cloudflare:sockets`, no settlement or TestNet URL literal;
// - no test-only code survives (debug RPC, sign hold, provider-down switch, ephemeral-key switch, egress
//   probe); the stub IdP is not part of payg-mcp.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { privateTempDir } from "../../rental-server/test/helpers.ts";
import { type BuiltScript, buildMcpWorkers, MCP_SCRIPTS, REPO_ROOT, SCRIPTS } from "../src/build.ts";

const built: Record<string, BuiltScript> = await buildMcpWorkers({ outDir: privateTempDir("payg-cf4-scan-") });
const testBuilt: Record<string, BuiltScript> = await buildMcpWorkers({ outDir: privateTempDir("payg-cf4-scan-t-"), testBuild: true });

const FORBIDDEN_INPUTS = [
  /apps\/rental-mcp\/src\/payments\/index\.ts$/,
  /apps\/rental-mcp\/src\/payments\/(keystore|keystore-backend|unlock|live-evidence)\.ts$/,
  /apps\/rental-mcp\/src\/payments\/live\//,
  /apps\/rental-mcp\/src\/runtime\/(live-runtime|network-guard|mock-runtime|mock-facilitator|mock-facilitator-core|mock-facilitator-main)\.ts$/,
  /apps\/rental-mcp\/src\/(main|protected-file|index)\.ts$/,
  /apps\/rental-mcp\/src\/dashboard\//,
  /apps\/rental-mcp\/src\/cli\/(?!settlement-label\.ts$)/,
  /apps\/(rental-server|composite-provider|device-sim)\/src\/main\.ts$/,
  /apps\/cloudflare\/src\/mcp\/stub-idp-worker\.ts$/,
  /apps\/cloudflare\/src\/(provider|composite|device|mock-facilitator|router)-worker\.ts$/,
  /apps\/e2e\//,
  /\/test\//,
];
const ALLOWED_PAYMENT_FILES = new Set(
  ["algorand", "canonical", "intent", "evidence", "journal", "policy", "signer", "coordinator", "provider-submitter", "submitter"].map(
    (m) => `apps/rental-mcp/src/payments/${m}.ts`,
  ),
);
const FORBIDDEN_EXTERNALS = /^(node:)?(sqlite|net|http|https|http2|tls|dgram|child_process|cluster|worker_threads)$|^cloudflare:sockets$/;
const TEST_ONLY = [
  "dumpTables",
  "alarmState",
  "holdNextSign",
  "releaseSign",
  "setProviderDown",
  "TEST_EPHEMERAL_MOCK_KEY",
  "test reset",
  "__test/egress",
  "test: provider unreachable",
];
const count = (text: string, re: RegExp) => (text.match(re) ?? []).length;

describe("Task 015 CF-4: payg-mcp bundle scan (non-test build)", () => {
  test("payg-mcp is built separately from the five role scripts (they stay free of payment modules)", () => {
    assert.deepEqual(Object.keys(built).sort(), Object.keys(MCP_SCRIPTS).sort());
    for (const n of Object.keys(MCP_SCRIPTS)) assert.ok(!(n in SCRIPTS), `${n} must not be a role script`);
  });

  test("payg-mcp: MOCK-path payment core only; no live/keystore/unlock, Node runtime or file store", () => {
    const inputs = built["payg-mcp"].inputs;
    for (const input of inputs) for (const re of FORBIDDEN_INPUTS) assert.ok(!re.test(input), `payg-mcp bundles ${input} (matches ${re})`);
    const payments = inputs.filter((i) => i.startsWith("apps/rental-mcp/src/payments/"));
    for (const p of payments) assert.ok(ALLOWED_PAYMENT_FILES.has(p), `payg-mcp bundles payment module ${p}`);
    for (const m of ["coordinator", "signer", "journal", "policy"])
      assert.ok(payments.includes(`apps/rental-mcp/src/payments/${m}.ts`), `the unchanged ${m}.ts is bundled`);
    for (const f of [
      "apps/cloudflare/src/mcp/do-protected-file.ts",
      "apps/cloudflare/src/mcp/payments-mock.ts",
      "apps/cloudflare/src/mcp/keystore-constants.ts",
      "apps/rental-mcp/src/runtime/persistent-mock-signing.ts",
      "apps/rental-mcp/src/runtime/hosted-mock-runtime.ts",
      "apps/rental-mcp/src/server.ts",
    ])
      assert.ok(inputs.includes(f), `bundles ${f}`);
    for (const e of built["payg-mcp"].externals) assert.ok(!FORBIDDEN_EXTERNALS.test(e), `payg-mcp imports ${e}`);
  });

  test("payg-mcp: exactly one coordinator and one guarded signer construction site", () => {
    const text = readFileSync(built["payg-mcp"].path, "utf8");
    assert.equal(count(text, /new PaymentCoordinator\(/g), 1);
    assert.equal(count(text, /new GuardedSigner\(/g), 1);
    assert.ok(!/KeystoreSigningBackend|unlockKeystore|decryptSeed|scrypt/.test(text), "no keystore/unlock code");
  });

  test("payg-mcp: no settlement or network URL literal, no node:sqlite import", () => {
    const text = readFileSync(built["payg-mcp"].path, "utf8");
    assert.ok(!/algonode|algoexplorer|https?:\/\/127\.0\.0\.1:84\d\d|testnet-api\./.test(text));
    assert.ok(!/from\s+["']node:sqlite["']/.test(text));
  });

  for (const name of Object.keys(MCP_SCRIPTS)) {
    test(`${name}: no test-only code in the non-test build`, () => {
      const text = readFileSync(built[name].path, "utf8");
      for (const s of TEST_ONLY) assert.ok(!text.includes(s), `${name} contains test-only ${s}`);
    });
  }

  test("payg-stub-idp: no payment module and no DO", () => {
    const inputs = built["payg-stub-idp"].inputs;
    assert.deepEqual(
      inputs.filter((i) => i.includes("rental-mcp")),
      [],
    );
    assert.ok(!/class \w+DO\b/.test(readFileSync(built["payg-stub-idp"].path, "utf8")));
  });

  test("the test build does carry the debug RPC (so the scan above is meaningful)", () => {
    const text = readFileSync(testBuilt["payg-mcp"].path, "utf8");
    for (const s of ["dumpTables", "holdNextSign", "TEST_EPHEMERAL_MOCK_KEY"]) assert.ok(text.includes(s), s);
  });

  test("CF-4 Workers sources: no process.env, no module-scope randomness, no payments/index.ts import", () => {
    const dir = join(REPO_ROOT, "apps/cloudflare/src/mcp");
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts") && statSync(join(dir, x)).isFile())) {
      const src = readFileSync(join(dir, f), "utf8");
      if (!["build-local.ts", "mcp-wrangler.ts", "mcp-layout.ts"].includes(f))
        assert.ok(!/process\.(env|argv)/.test(src), `${f} reads process`);
      assert.ok(!/from\s+["'][^"']*payments\/index(\.ts)?["']/.test(src), `${f} imports payments/index.ts`);
      assert.ok(!/from\s+["'](cloudflare:sockets|node:net|node:http|node:https)["']/.test(src), `${f} imports a socket/HTTP module`);
      for (const line of src.split("\n").filter((l) => /^\S/.test(l)))
        assert.ok(
          !/randomBytes\(|randomUUID\(|Math\.random\(|getRandomValues\(|setTimeout\(|setInterval\(/.test(line),
          `${f}: module-scope ${line}`,
        );
    }
  });
});
