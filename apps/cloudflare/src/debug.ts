// Test-build-only debug RPC (Task 015 CF-3, design §5.1): `dumpTables()` returns every table of a
// DO's SQLite storage, so the Miniflare topology E2E and drills can check state the way the Node
// E2E opens provider SQLite files read-only (apps/e2e/src/storyline.ts). It is attached to the DO
// classes only inside `if (__PAYG_TEST_BUILD__)` blocks, so a normal (deployable) bundle contains
// neither the method nor this module (the bundle scan test checks that the name is absent).
// Sealed values stay sealed: this returns what is stored, nothing is decrypted.
import type { DurableObjectStorage } from "cloudflare:workers";

export type TableDump = Record<string, Record<string, unknown>[]>;

export function dumpTables(storage: DurableObjectStorage): TableDump {
  const names = storage.sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
    )
    .toArray()
    .map((r) => r.name);
  const out: TableDump = {};
  for (const n of names) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) continue;
    out[n] = storage.sql
      .exec(`SELECT * FROM "${n}"`)
      .toArray()
      .map((r) => ({ ...r }));
  }
  return out;
}
