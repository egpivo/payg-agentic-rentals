// Pre-launch checker for provider instances started together (Task 007.2, Gate C2).
//   node --import tsx apps/rental-server/src/check-instances.ts config/providers/a.json config/providers/b.json ...
// Validates each file (secrets resolved from the env vars the files name) and refuses (exit 1)
// if any two instances share providerId, DB path, payTo, a port or credentials. Prints no secrets.
import { findInstanceConflicts, loadProviderConfig, ProviderConfigError } from "./provider-config.ts";

const files = process.argv.slice(2);
try {
  if (files.length === 0) throw new ProviderConfigError("usage: check-instances <config.json>...");
  const instances = files.map((f) => loadProviderConfig(f));
  const conflicts = findInstanceConflicts(instances);
  if (conflicts.length) {
    process.stderr.write(`${JSON.stringify({ ok: false, conflicts })}\n`);
    process.exit(1);
  }
  process.stdout.write(
    `${JSON.stringify({ ok: true, instances: instances.map((i) => ({ providerId: i.providerId, port: i.port, devicePort: i.device?.port ?? null, payTo: i.payTo, dbPath: i.dbPath, resources: i.catalog.map((r) => r.resourceId) })) })}\n`,
  );
} catch (e) {
  process.stderr.write(`${JSON.stringify({ ok: false, error: (e as Error).message })}\n`);
  process.exit(1);
}
