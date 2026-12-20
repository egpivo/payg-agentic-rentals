// `npm run demo:up` (Task 010.2, Gate D2): start the full local recursive topology, print one
// ready summary, keep running until SIGINT/SIGTERM, then stop every child (no orphans) and remove
// the private run directory. MOCK payments only; every process listens on 127.0.0.1 only.
//
//   DEMO_KEEP_DIR=1   keep the run directory (DBs, logs, network-guard.jsonl) after shutdown
//
// The customer MCP is not started here: `npm run demo:e2e` drives one (see docs/operations/ror-demo.md),
// or point any MCP client at `npm run start:mcp` with the printed PAYG_* values.
import { startTopology } from "./topology.ts";

const out = (event: string, fields: Record<string, unknown> = {}) =>
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`);

const t = await startTopology({ log: (l) => out("demo.starting", { step: l }) });
out("demo.ready", {
  mode: "mock",
  bind: "127.0.0.1",
  runDir: t.dir,
  facilitator: { url: t.facUrl, pid: t.fac.pid },
  primitives: t.primitives.map((p) => ({
    providerId: p.providerId,
    url: p.url,
    device: p.deviceUrl,
    payTo: p.payTo,
    pids: [p.serverPid, p.devicePid],
  })),
  composites: t.composites.map((c) => ({ providerId: c.providerId, url: c.url, payTo: c.payTo, resources: c.resources, pid: c.proc.pid })),
  customer: {
    note: "start the customer MCP with these values (mock mode, loopback only)",
    PAYG_PAYMENT_MODE: "mock",
    PAYG_PROVIDER_URL: t.customerTarget.url,
    PAYG_DEVICE_URL: t.customerTarget.url,
    PAYG_MCP_CAPABILITY: "reserve",
  },
  networkGuardLog: t.guardLog,
});

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  out("demo.stopping", { signal });
  if (process.env.DEMO_KEEP_DIR === "1") await t.stop();
  else await t.teardown();
  out("demo.stopped", { pids: t.pids().map((p) => p.pid) });
  process.exit(0);
};
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
