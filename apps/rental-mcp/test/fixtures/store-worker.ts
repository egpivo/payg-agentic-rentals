// Child process for the multi-process secrets-store test: appends N records to a shared store.
import { SecretsStore } from "../../src/secrets-store.ts";

const [home, tag, nRaw] = process.argv.slice(2);
const store = new SecretsStore(home, { lockTimeoutMs: 30_000 });
const n = Number(nRaw);
for (let i = 0; i < n; i++) {
  await store.update((d) => {
    d.reservations.push({
      localId: `${tag}-${i}`,
      agentRef: d.agentRef,
      idempotencyKey: `idem-${tag}-${i}`,
      renterKey: `key-${tag}-${i}`.padEnd(43, "x"),
      request: { resourceId: "dev-scope-01", durationSec: 300, payer: "P" },
      status: "pending",
      rentalId: null,
      delivered: false,
      lastError: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  });
}
