// Task 010.1 (Gate D1): loopback-only network guard for mock payment mode.
//
// Mock mode must never reach a facilitator, algod, indexer or any other non-local service. The
// configuration already refuses non-loopback provider and device URLs; this guard is the second,
// process-wide line: every fetch() and every TCP connect of this process is checked BEFORE any
// socket is opened, and a non-loopback destination is refused (MOCK_NETWORK_REFUSED).
import net from "node:net";
import { isLoopbackHost } from "../config.ts";

export class NetworkRefused extends Error {
  readonly code: string;
  constructor(message: string, code = "MOCK_NETWORK_REFUSED") {
    super(message);
    this.code = code;
  }
}

type HostPredicate = (host: string) => boolean;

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

function guardedFetch(
  inner: typeof fetch,
  allowed: HostPredicate,
  refuse: () => NetworkRefused,
  onRefused?: (host: string) => void,
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const u = urlOf(input);
    if (!u || (u.protocol !== "http:" && u.protocol !== "https:") || !allowed(u.hostname)) {
      onRefused?.(u?.hostname ?? "invalid-url");
      throw refuse();
    }
    return inner(input, init);
  }) as typeof fetch;
}

const mockRefusal = () => new NetworkRefused("mock payment mode: non-loopback network access refused");

/** fetch() that refuses non-loopback (and non-http) destinations without calling `inner`. */
export function loopbackOnlyFetch(inner: typeof fetch, onRefused?: (host: string) => void): typeof fetch {
  return guardedFetch(inner, isLoopbackTarget, mockRefusal, onRefused);
}

/**
 * Task 014A (live TestNet mode): loopback plus an explicit list of host names (algod, indexer).
 * Exact, case-insensitive host match; no wildcards, no IP ranges, http(s) only.
 */
export function allowListPredicate(hosts: readonly string[]): HostPredicate {
  const set = new Set(hosts.map((h) => h.toLowerCase()));
  return (host) => isLoopbackTarget(host) || set.has(host.replace(/^\[|\]$/g, "").toLowerCase());
}
const liveRefusal = () => new NetworkRefused("live payment mode: destination is not on the network allow-list", "LIVE_NETWORK_REFUSED");
export function allowListFetch(inner: typeof fetch, hosts: readonly string[], onRefused?: (host: string) => void): typeof fetch {
  return guardedFetch(inner, allowListPredicate(hosts), liveRefusal, onRefused);
}

type ConnectFn = (...args: unknown[]) => unknown;
/** Target host of a net.Socket#connect call (options object, or (port, host)). Path = unix socket. */
function connectTarget(args: unknown[], allowed: HostPredicate = isLoopbackTarget): { local: true } | { local: false; host: string } {
  let a = args[0];
  if (Array.isArray(a)) a = a[0]; // internal normalized form: [options, cb]
  if (a && typeof a === "object") {
    const o = a as { path?: unknown; host?: unknown };
    if (typeof o.path === "string") return { local: true };
    const host = typeof o.host === "string" ? o.host : "localhost";
    return allowed(host) ? { local: true } : { local: false, host };
  }
  if (typeof a === "string" && !/^\d+$/.test(a)) return { local: true }; // unix socket path
  const host = typeof args[1] === "string" ? args[1] : "localhost";
  return allowed(host) ? { local: true } : { local: false, host };
}

/** Wrap a Socket#connect implementation so non-loopback targets are refused before connecting. */
export function guardConnect(
  original: ConnectFn,
  onRefused?: (host: string) => void,
  allowed: HostPredicate = isLoopbackTarget,
  refuse: () => NetworkRefused = mockRefusal,
): ConnectFn {
  return function (this: unknown, ...args: unknown[]) {
    const t = connectTarget(args, allowed);
    if (!t.local) {
      onRefused?.(t.host);
      throw refuse();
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

/**
 * Task 014A: install the live guard (loopback + the given hosts) for this process. Mutually
 * exclusive with the loopback-only guard: whichever is installed first wins, the other refuses.
 */
export function installAllowListGuard(hosts: readonly string[], onRefused?: (host: string) => void) {
  if (installed) throw new Error("a network guard is already installed");
  if (hosts.length === 0) throw new Error("live network allow-list is empty");
  installed = true;
  const allowed = allowListPredicate(hosts);
  globalThis.fetch = allowListFetch(globalThis.fetch.bind(globalThis), hosts, onRefused);
  const proto = net.Socket.prototype as unknown as { connect: ConnectFn };
  proto.connect = guardConnect(proto.connect, onRefused, allowed, liveRefusal);
}
