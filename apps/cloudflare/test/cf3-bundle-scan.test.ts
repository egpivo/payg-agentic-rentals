// Task 015 CF-3: what goes into the deployable Worker bundles after CF-3 (design §2.2 scanner rule,
// §5.1 "dumpTables() compiled only into the Miniflare test build", CF-0 F-1/F-2). Normal (non-test)
// build of every role script:
// - payg-composite bundles the composite provider and the stock x402 client, but no payer-side
//   payment core (no coordinator, signer, journal, policy, keystore, unlock, live code, no
//   payments/ module at all), no Node entry point, no file-based secrets or launcher;
// - no test-only debug code survives anywhere: dumpTables, the alarm/state probes, the settle hold,
//   the "down" switch, the reset and the fetch probe are absent from every non-test bundle;
// - each role bundle contains only its own DO class (payg-composite does not carry ProviderDO etc.).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { privateTempDir } from "../../rental-server/test/helpers.ts";
import { type BuiltScript, buildWorkers, SCRIPTS } from "../src/build.ts";
import { ROLES } from "../src/miniflare-options.ts";

const built: Record<string, BuiltScript> = await buildWorkers({ outDir: privateTempDir("payg-cf3-scan-") });
const testBuilt: Record<string, BuiltScript> = await buildWorkers({ outDir: privateTempDir("payg-cf3-scan-t-"), testBuild: true });

const TEST_ONLY = [
  "dumpTables",
  "alarmState",
  "holdNextSettle",
  "releaseSettle",
  "setDown",
  "probeFetch",
  "testOp",
  "payg_test_fault",
  "TEST_PROVIDER_DOWN",
  "test reset",
];
const ALL_CLASSES = ["ProviderDO", "CompositeDO", "DeviceDO", "MockFacilitatorDO"];

describe("Task 015 CF-3: Worker bundle scan (non-test build)", () => {
  test("payg-composite is one of the role scripts (D-4(b))", () => {
    assert.ok("payg-composite" in SCRIPTS);
    assert.ok(built["payg-composite"]);
  });

  test("payg-composite: composite provider in, payer-side payment core and Node-only modules out", () => {
    const inputs = built["payg-composite"].inputs;
    for (const f of [
      "apps/composite-provider/src/instance.ts",
      "apps/composite-provider/src/orchestrator.ts",
      "apps/cloudflare/src/component-payer.ts",
    ])
      assert.ok(inputs.includes(f), `bundles ${f}`);
    assert.deepEqual(
      inputs.filter((i) => i.startsWith("apps/rental-mcp/src/payments/")),
      [],
      "no payments/ module",
    );
    for (const i of inputs) {
      assert.ok(!/apps\/composite-provider\/src\/main\.ts$/.test(i), "no Node entry point");
      assert.ok(
        !/apps\/rental-mcp\/src\/(main|server|protected-file|secrets-store)\.ts$|runtime\/(live-runtime|network-guard|mock-runtime|mock-signing|mock-facilitator)\.ts$/.test(
          i,
        ),
        i,
      );
      assert.ok(!/apps\/(cloudflare\/src\/(provider|device|mock-facilitator|router)-worker|e2e\/)|\/test\//.test(i), `foreign module ${i}`);
    }
    const text = readFileSync(built["payg-composite"].path, "utf8");
    assert.ok(!/127\.0\.0\.1:84\d\d/.test(text), "no Node topology URL (bundled configs carry ids, design §2.4 item 2)");
    assert.ok(!text.includes("algodUrl:"), "the Workers payer has no algod URL");
    assert.ok(!/from\s+["']node:sqlite["']/.test(text));
  });

  for (const name of Object.keys(SCRIPTS)) {
    test(`${name}: no test-only debug code; only its own DO class`, () => {
      const text = readFileSync(built[name].path, "utf8");
      for (const s of TEST_ONLY) assert.ok(!text.includes(s), `${name} contains test-only ${s}`);
      const own = Object.values(ROLES[name].durableObjects);
      for (const c of ALL_CLASSES.filter((x) => !own.includes(x)))
        assert.ok(!new RegExp(`(class ${c}\\b|\\b${c} = class\\b)`).test(text), `${name} carries ${c}`);
      for (const c of own) assert.ok(new RegExp(`(class ${c}\\b|\\b${c} = class\\b)`).test(text), `${name} defines ${c}`);
    });
  }

  test("the test build does carry the debug RPC (so the scan above is meaningful)", () => {
    for (const name of ["payg-provider", "payg-composite", "payg-mock-facilitator"])
      assert.ok(readFileSync(testBuilt[name].path, "utf8").includes("dumpTables"), `${name} test build has dumpTables`);
  });
});
