// `npm run demo:up` (Task 010.2, Gate D2): start the full local recursive topology, print one
// ready summary, keep running until SIGINT/SIGTERM, then stop every child (no orphans) and remove
// the private run directory. MOCK payments only; every process listens on 127.0.0.1 only.
//
//   DEMO_KEEP_DIR=1   keep the run directory (DBs, logs, network-guard.jsonl) after shutdown
//
// The customer MCP is not started here: `npm run demo:e2e` drives one (see docs/operations/ror-demo.md),
// or point any MCP client at `npm run start:mcp` with the printed PAYG_* values.
// Task 011.0: demo:up also creates the customer MCP home (PAYG_MCP_HOME) with a DEMO/MOCK owner
// spending policy (policy.json, 0600) for the printed provider, so following the printed values
// works. The home lives in the run directory and is removed on shutdown (kept with DEMO_KEEP_DIR=1).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTopology, type Topology } from "./topology.ts";

const out = (event: string, fields: Record<string, unknown> = {}) =>
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`);

// Signal handlers are installed BEFORE demo.ready is printed: a supervisor may send SIGTERM the
// moment it reads that line, and a signal with no handler yet kills the process outright (exit code
// null, children orphaned, run directory kept). A signal during startup is remembered and handled
// as soon as the topology is up (startTopology tears itself down if startup fails).
let t: Topology | undefined;
let pending: string | undefined;
let stopping = false;
const shutdown = async (signal: string) => {
  if (!t) {
    pending ??= signal;
    return;
  }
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

t = await startTopology({ log: (l) => out("demo.starting", { step: l }) });
if (pending) await shutdown(pending);
const customerHome = t.customerHome("demo-up", t.customerTarget.url);
// policy.json is a strict schema, so the demo label lives next to it.
writeFileSync(
  join(customerHome, "DEMO_POLICY.txt"),
  "policy.json in this directory is a DEMO/MOCK spending policy written by `npm run demo:up`.\n" +
    "It only allows simulated (MOCK) payments to the local demo composite. Do not reuse it for any real payment.\n",
  { mode: 0o600 },
);
out("demo.ready", {
  mode: "MOCK",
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
    note: "start the customer MCP (npm run start:mcp) with these values (MOCK mode, loopback only, simulated payments)",
    policy: {
      file: join(customerHome, "policy.json"),
      kind: "DEMO/MOCK owner policy written by demo:up; simulated payments to the demo composite only",
      limits: t.topo.customer.policy,
    },
    PAYG_PAYMENT_MODE: "mock",
    PAYG_MCP_HOME: customerHome,
    PAYG_PROVIDER_URL: t.customerTarget.url,
    PAYG_DEVICE_URL: t.customerTarget.url,
    PAYG_MCP_CAPABILITY: "reserve",
  },
  networkGuardLog: t.guardLog,
});
