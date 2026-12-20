// Settlement endpoints of a provider process (Task 010.1, Gate D1).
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
