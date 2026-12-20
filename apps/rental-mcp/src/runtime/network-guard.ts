// Task 010.1 (Gate D1): loopback-only network guard for mock payment mode.
//
// Mock mode must never reach a facilitator, algod, indexer or any other non-local service. The
// configuration already refuses non-loopback provider and device URLs; this guard is the second,
// process-wide line: every fetch() and every TCP connect of this process is checked BEFORE any
// socket is opened, and a non-loopback destination is refused (MOCK_NETWORK_REFUSED).
import net from "node:net";
import { isLoopbackHost } from "../config.ts";

export class NetworkRefused extends Error {
  readonly code = "MOCK_NETWORK_REFUSED";
}

const LOOPBACK_IP = /^(?:127(?:\.\d{1,3}){3}|::1|::ffff:127(?:\.\d{1,3}){3})$/;
/** Loopback by name or address. Unix-domain sockets (no host) are local and allowed. */
export const isLoopbackTarget = (host: string | undefined | null) => {
  if (host === undefined || host === null || host === "") return false;
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return isLoopbackHost(h) || LOOPBACK_IP.test(h);
};

const urlOf = (input: Parameters<typeof fetch>[0]): URL | null => {
  try {
    if (typeof input === "string") return new URL(input);
    if (input instanceof URL) return input;
    return new URL((input as Request).url);
  } catch {
    return null;
  }
};

/** fetch() that refuses non-loopback (and non-http) destinations without calling `inner`. */
export function loopbackOnlyFetch(inner: typeof fetch, onRefused?: (host: string) => void): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const u = urlOf(input);
    if (!u || (u.protocol !== "http:" && u.protocol !== "https:") || !isLoopbackTarget(u.hostname)) {
      onRefused?.(u?.hostname ?? "invalid-url");
      throw new NetworkRefused("mock payment mode: non-loopback network access refused");
    }
    return inner(input, init);
  }) as typeof fetch;
}

type ConnectFn = (...args: unknown[]) => unknown;
/** Target host of a net.Socket#connect call (options object, or (port, host)). Path = unix socket. */
function connectTarget(args: unknown[]): { local: true } | { local: false; host: string } {
  let a = args[0];
  if (Array.isArray(a)) a = a[0]; // internal normalized form: [options, cb]
  if (a && typeof a === "object") {
    const o = a as { path?: unknown; host?: unknown };
    if (typeof o.path === "string") return { local: true };
    const host = typeof o.host === "string" ? o.host : "localhost";
    return isLoopbackTarget(host) ? { local: true } : { local: false, host };
  }
  if (typeof a === "string" && !/^\d+$/.test(a)) return { local: true }; // unix socket path
  const host = typeof args[1] === "string" ? args[1] : "localhost";
  return isLoopbackTarget(host) ? { local: true } : { local: false, host };
}

/** Wrap a Socket#connect implementation so non-loopback targets are refused before connecting. */
export function guardConnect(original: ConnectFn, onRefused?: (host: string) => void): ConnectFn {
  return function (this: unknown, ...args: unknown[]) {
    const t = connectTarget(args);
    if (!t.local) {
      onRefused?.(t.host);
      throw new NetworkRefused("mock payment mode: non-loopback network access refused");
    }
    return original.apply(this, args);
  };
}

let installed = false;
/** Install both guards for this process (idempotent). */
export function installLoopbackOnlyGuard(onRefused?: (host: string) => void) {
  if (installed) return;
  installed = true;
  globalThis.fetch = loopbackOnlyFetch(globalThis.fetch.bind(globalThis), onRefused);
  const proto = net.Socket.prototype as unknown as { connect: ConnectFn };
  proto.connect = guardConnect(proto.connect, onRefused);
}
