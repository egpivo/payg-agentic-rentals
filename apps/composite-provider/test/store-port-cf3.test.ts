// Task 015 CF-3: the composite store and wiring on an already opened storage port (what the Workers
// CompositeDO uses). Node behaviour of the file path is unchanged (covered by the existing suites,
// which all run through createCompositeProvider -> wireCompositeProvider).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { NodeSqlPort, readSchemaVersion } from "@payg/rental-server";
import { COMPOSITE_SCHEMA_VERSION, CompositeStore } from "../src/store.ts";

describe("Task 015 CF-3: CompositeStore on a storage port", () => {
  test("requires an explicit secrets key (a port has no key file)", () => {
    assert.throws(() => new CompositeStore(new NodeSqlPort(":memory:"), () => 1), /requires secretsKey/);
  });

  test("initializes the schema on the port and seals the MOCK payer key with the given key", () => {
    const port = new NodeSqlPort(":memory:");
    const s = new CompositeStore(port, () => 1, { secretsKey: Buffer.alloc(32, 7) });
    assert.equal(s.db, port);
    assert.equal(readSchemaVersion(port), COMPOSITE_SCHEMA_VERSION);
    const key = s.loadMockPayerKey(() => "bW9jay1wYXllci1rZXktbWF0ZXJpYWwtZm9yLXRlc3Q=");
    assert.equal(key, "bW9jay1wYXllci1rZXktbWF0ZXJpYWwtZm9yLXRlc3Q=");
    const stored = port.prepare("SELECT key_b64 FROM mock_payer WHERE id = 1").get()!.key_b64 as string;
    assert.match(stored, /^enc:v1:/, "sealed at rest");
    const other = new CompositeStore(port, () => 1, { secretsKey: Buffer.alloc(32, 8) });
    assert.throws(() => other.loadMockPayerKey(() => "x"), /cannot open sealed value/, "another key does not open it");
  });
});
