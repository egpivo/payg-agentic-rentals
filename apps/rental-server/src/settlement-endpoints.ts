// Settlement endpoints of a provider process (Task 010.1, Gate D1; Task 014A TestNet slice).
import { checkLiveAck } from "@payg/rental-domain";
//
// There are NO defaults: FACILITATOR_URL, ALGOD_URL and INDEXER_URL must all be set explicitly,
// and in this phase they must be loopback URLs (the local mock facilitator, `npm run
// start:mock-facilitator`). A live facilitator/chain needs PROVIDER_LIVE_SETTLEMENT, which is
// refused until the owner approves Gate E1.
export class SettlementConfigError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface SettlementEndpoints {
  mode: "mock";
  facilitatorUrl: string;
  algodUrl: string;
  indexerUrl: string;
}

/** Task 014A: a primitive provider settling on Algorand TestNet (Gate E1 ack required). */
export interface TestnetSettlementEndpoints {
  mode: "testnet";
  facilitatorUrl: string;
  algodUrl: string;
  indexerUrl: string;
  /** The verified ack, passed on to createProviderInstance (second, independent check). */
  liveAck: string;
}

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;
export const isLoopbackUrl = (raw: string) => {
  try {
    const u = new URL(raw);
    return (u.protocol === "http:" || u.protocol === "https:") && LOOPBACK.test(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
};

export function settlementEndpoints(env: NodeJS.ProcessEnv): SettlementEndpoints {
  if (env.PROVIDER_LIVE_SETTLEMENT !== undefined && env.PROVIDER_LIVE_SETTLEMENT !== "")
    throw new SettlementConfigError(
      "LIVE_MODE_NOT_AUTHORIZED",
      "live settlement is not authorized: a live facilitator/chain requires owner approval of Gate E1",
    );
  const out: Record<string, string> = {};
  for (const k of ["FACILITATOR_URL", "ALGOD_URL", "INDEXER_URL"] as const) {
    const v = env[k]?.trim();
    if (!v) throw new SettlementConfigError(`${k}_REQUIRED`, `${k} is required (there is no default)`);
    if (!isLoopbackUrl(v))
      throw new SettlementConfigError(`${k}_NOT_LOOPBACK`, `${k} must be a loopback URL: settlement is mock only until Gate E1`);
    out[k] = v.replace(/\/+$/, "");
  }
  return { mode: "mock", facilitatorUrl: out.FACILITATOR_URL, algodUrl: out.ALGOD_URL, indexerUrl: out.INDEXER_URL };
}

/**
 * Listen address of a provider/device process (Task 010.1 final review). Settlement is mock-only
 * until Gate E1, so every process binds 127.0.0.1 by default; BIND_HOST may name another loopback
 * address, and anything else (0.0.0.0, ::, a LAN address) is refused.
 */
export function bindHost(env: NodeJS.ProcessEnv): string {
  const h = env.BIND_HOST?.trim() || "127.0.0.1";
  if (!/^(?:127(?:\.\d{1,3}){3}|::1|localhost)$/i.test(h))
    throw new SettlementConfigError("BIND_HOST_NOT_LOOPBACK", "BIND_HOST must be a loopback address in mock settlement mode");
  return h;
}

/**
 * Reconciler interval of a provider/composite process (Task 010.2). RECONCILE_INTERVAL_MS lets a
 * local E2E run use a short interval; unset keeps the process default. 100 ms .. 1 h, integer.
 */
export function reconcileIntervalMs(env: NodeJS.ProcessEnv, defaultMs: number): number {
  const raw = env.RECONCILE_INTERVAL_MS?.trim();
  if (!raw) return defaultMs;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < 100 || n > 3_600_000)
    throw new SettlementConfigError("RECONCILE_INTERVAL_INVALID", "RECONCILE_INTERVAL_MS must be an integer between 100 and 3600000");
  return n;
}

/**
 * Task 014A: endpoints of a PRIMITIVE rental-server (never a composite: composite settlement stays
 * MOCK until Task 008). PROVIDER_LIVE_SETTLEMENT unset → exactly settlementEndpoints() (mock,
 * loopback). PROVIDER_LIVE_SETTLEMENT=testnet → requires PROVIDER_LIVE_ACK = GATE_E1_ACK and three
 * explicit https URLs (facilitator, algod, indexer; no defaults, no credentials, no loopback). Any
 * other value (including "mainnet") is refused. Network identity (TestNet genesis) is verified by
 * the chain client at startup and on every lookup.
 */
export function providerSettlementEndpoints(env: NodeJS.ProcessEnv): SettlementEndpoints | TestnetSettlementEndpoints {
  const live = env.PROVIDER_LIVE_SETTLEMENT?.trim();
  if (!live) return settlementEndpoints(env);
  if (live !== "testnet")
    throw new SettlementConfigError("LIVE_MODE_NOT_AUTHORIZED", "PROVIDER_LIVE_SETTLEMENT accepts only 'testnet' (MainNet is refused)");
  const ack = checkLiveAck(env.PROVIDER_LIVE_ACK);
  if (!ack.ok) throw new SettlementConfigError("LIVE_MODE_NOT_AUTHORIZED", `TestNet settlement needs the Gate E1 ack (${ack.code})`);
  const out: Record<string, string> = {};
  for (const k of ["FACILITATOR_URL", "ALGOD_URL", "INDEXER_URL"] as const) {
    const v = env[k]?.trim();
    if (!v) throw new SettlementConfigError(`${k}_REQUIRED`, `${k} is required (there is no default)`);
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      throw new SettlementConfigError(`${k}_INVALID`, `${k} is not a valid URL`);
    }
    if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || isLoopbackUrl(v))
      throw new SettlementConfigError(`${k}_INVALID`, `${k} must be a public https URL without credentials or query in testnet mode`);
    out[k] = v.replace(/\/+$/, "");
  }
  return {
    mode: "testnet",
    facilitatorUrl: out.FACILITATOR_URL,
    algodUrl: out.ALGOD_URL,
    indexerUrl: out.INDEXER_URL,
    liveAck: env.PROVIDER_LIVE_ACK?.trim() ?? "",
  };
}

/** Lora TestNet explorer link for a confirmed txId (chain evidence only; never for mock). */
export const TESTNET_EXPLORER_TX = (txId: string) => `https://lora.algokit.io/testnet/transaction/${encodeURIComponent(txId)}`;
