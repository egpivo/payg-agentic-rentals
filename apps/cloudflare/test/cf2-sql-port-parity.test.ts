// Task 015 CF-2 exit criterion "parity tests green" (design §5.1 "Storage port parity"): the same
// SqlPort contract that CF-1 runs against NodeSqlPort (`rental-server/test/sql-port-contract.ts`,
// unchanged) runs here against DoSqlPort inside workerd, one fresh Durable Object per case. Covers
// migrations v1 to v3 on an empty DO (including the v3 table rebuild under DO foreign keys),
// `.changes === 1` on indexed tables (SELECT changes(), not rowsWritten), INSERT OR IGNORE,
// rollback, I1, I3, I8, foreign keys and unique-violation detection.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import { startCf } from "./fixtures/cf-harness.ts";

const cf = await startCf();
after(() => cf.close());
const names = (await (await cf.fetch("http://harness/sql/cases")).json()) as string[];
const nonce = randomUUID();

describe("Task 015 CF-2: SqlPort contract on Durable Object SQLite (workerd)", () => {
  test("the contract registers the same 10 cases as on Node", () => {
    assert.equal(names.length, 10);
  });

  names.forEach((name, index) => {
    test(name, async () => {
      const r = (await (await cf.fetch(`http://harness/sql/run?index=${index}&nonce=${nonce}`)).json()) as {
        ok: boolean;
        name: string;
        error?: string;
      };
      assert.equal(r.name, name);
      assert.ok(r.ok, r.error);
    });
  });

  test("no outbound request left workerd", () => {
    assert.deepEqual(cf.outbound, []);
  });
});
