// The DO's own record of which instance it is (Task 015 CF-2/CF-3): `<tenant>/<id>` is written to
// `payg_do_instance` on first use and every later request must name the same instance (a routing
// bug cannot reuse another instance's state). The alarm handler, which has no request, reads it back.
import type { SqlPort } from "../../rental-server/src/sql-port.ts";
import { isInstanceId, isTenant } from "./identity.ts";

export const INSTANCE_DDL = "CREATE TABLE IF NOT EXISTS payg_do_instance (name TEXT NOT NULL)";

export function recordedName(db: SqlPort): { tenant: string; id: string } | null {
  const row = db.prepare("SELECT name FROM payg_do_instance").get();
  const m = row ? /^([^/]+)\/([^/]+)$/.exec(String(row.name)) : null;
  return m && isTenant(m[1]) && isInstanceId(m[2]) ? { tenant: m[1], id: m[2] } : null;
}

/** Record `name` on first use; refuse a different name later (DO_NAME_MISMATCH). */
export function claimName(db: SqlPort, name: string): void {
  db.transaction(() => {
    const row = db.prepare("SELECT name FROM payg_do_instance").get();
    if (row && row.name !== name) throw Object.assign(new Error("DO name mismatch"), { code: "DO_NAME_MISMATCH" });
    if (!row) db.prepare("INSERT INTO payg_do_instance (name) VALUES (?)").run(name);
  });
}
