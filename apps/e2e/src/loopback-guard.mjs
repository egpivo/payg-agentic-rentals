// Task 010.2 (Gate D2): process-wide loopback-only network guard + recorder for EVERY demo process.
//
// Loaded with NODE_OPTIONS="--import <this file>" by the demo launcher, so it runs in the mock
// facilitator, every rental-server / device-sim (also the grandchildren of providers:up), both
// composite providers and the customer MCP before any application code. Plain ESM (no TypeScript
// loader needed at that point).
//
// Every outbound TCP connect (net.Socket#connect: covers http, https, fetch/undici and tls) is
// checked BEFORE a socket is opened. A non-loopback target is refused (throws) and recorded.
// Records go to PAYG_NET_GUARD_LOG (JSONL, append-only):
//   {"event":"guard.installed","pid":..,"role":..}   once per process
//   {"event":"network.refused","pid":..,"role":..,"host":..}   per refused attempt (expected: none)
// Unix-domain sockets (no host) are local and allowed. Hostnames other than "localhost" are refused
// (no DNS lookup is attempted).
import { appendFileSync } from "node:fs";
import net from "node:net";
import { isMainThread } from "node:worker_threads";

const LOG = process.env.PAYG_NET_GUARD_LOG;
const ROLE = process.env.PAYG_NET_GUARD_ROLE ?? "unknown";
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|::1|::ffff:127(?:\.\d{1,3}){3})$/i;

const record = (event, fields = {}) => {
  if (!LOG) return;
  try {
    appendFileSync(LOG, `${JSON.stringify({ t: new Date().toISOString(), event, pid: process.pid, mainThread: isMainThread, role: ROLE, ...fields })}\n`, {
      mode: 0o600,
    });
  } catch {}
};

const isLoopback = (h) => typeof h === "string" && LOOPBACK.test(h.replace(/^\[|\]$/g, ""));

/** null = local (allowed); otherwise the refused host. */
function target(args) {
  let a = args[0];
  if (Array.isArray(a)) a = a[0];
  if (a && typeof a === "object") {
    if (typeof a.path === "string") return null;
    const host = typeof a.host === "string" ? a.host : "localhost";
    return isLoopback(host) ? null : host;
  }
  if (typeof a === "string" && !/^\d+$/.test(a)) return null;
  const host = typeof args[1] === "string" ? args[1] : "localhost";
  return isLoopback(host) ? null : host;
}

if (!globalThis.__paygLoopbackGuard) {
  globalThis.__paygLoopbackGuard = true;
  const proto = net.Socket.prototype;
  const original = proto.connect;
  proto.connect = function (...args) {
    const refused = target(args);
    if (refused !== null) {
      record("network.refused", { host: String(refused) });
      const e = new Error("D2 demo: non-loopback network access refused");
      e.code = "DEMO_NETWORK_REFUSED";
      throw e;
    }
    return original.apply(this, args);
  };
  record("guard.installed");
}
