// Loopback port allocation for test/demo topologies.
//
// Probing port 0 and releasing it lets the OS hand the same port out again, so two independent
// probes inside one topology can return the same number (seen in CI: a device and a provider got the
// same port and providers:up correctly refused with providers.conflict). An allocator remembers every
// port it has handed out and re-probes on a repeat, so within one allocator a port is never returned
// twice. Another process can still take a released port before we bind it; dedup cannot prevent that.
import { createServer } from "node:net";

/** Ask the OS for a currently free 127.0.0.1 port (bind 0, read, release). */
export async function probeEphemeralPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve, reject) => {
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = s.address() as { port: number };
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

export type PortAllocator = (() => Promise<number>) & { readonly allocated: ReadonlySet<number> };

/** A port allocator that never returns the same port twice. `probe` is injectable for tests. */
export function createPortAllocator(probe: () => Promise<number> = probeEphemeralPort, maxAttempts = 50): PortAllocator {
  const allocated = new Set<number>();
  const next = async () => {
    for (let i = 0; i < maxAttempts; i++) {
      const port = await probe();
      if (!allocated.has(port)) {
        allocated.add(port);
        return port;
      }
    }
    throw new Error(`no unused port after ${maxAttempts} probes (${allocated.size} already allocated)`);
  };
  return Object.assign(next, { allocated: allocated as ReadonlySet<number> });
}
