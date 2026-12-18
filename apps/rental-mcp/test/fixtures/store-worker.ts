// Child process for the multi-process secrets-store tests.
//   append <home> <providerUrl> <tag> <n>   append n records
//   lock   <home> <providerUrl>             try one update; print the outcome code
import { SecretsStore, StoreError } from "../../src/secrets-store.ts";

const [mode, home, providerUrl, tag, nRaw] = process.argv.slice(2);
const store = new SecretsStore(home, providerUrl, { lockTimeoutMs: mode === "lock" ? 300 : 30_000 });
if (mode === "lock") {
  try {
    await store.update(() => {});
    process.stdout.write("OK");
  } catch (e) {
    process.stdout.write(e instanceof StoreError ? e.code : "ERROR");
  }
} else {
  for (let i = 0; i < Number(nRaw); i++) {
    await store.update((d) => {
      d.reservations.push({
        requestId: `${tag}-${i}`,
        providerUrl,
        agentRef: d.agentRef,
        idempotencyKey: `idem-${tag}-${i}`,
        renterKey: `key-${tag}-${i}`.padEnd(43, "x"),
        request: { resourceId: "dev-scope-01", durationSec: 300, payer: "P" },
        status: "pending",
        result: null,
        lastError: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    });
  }
}
