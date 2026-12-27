// Workers network guard (Task 015 CF-2, design §2.2): replaces `globalThis.fetch` at module load so
// that every URL fetch is refused. Only service-binding `Fetcher`s (env.X.fetch) and RPC stubs are
// usable. Same idea as the MCP's loopback-only guard (`rental-mcp/src/runtime/network-guard.ts`),
// stricter: no URL at all. No Workers entry imports `cloudflare:sockets` or `node:net` (bundle scan
// test). Workers has no platform-level egress deny, so this is defence in depth, not isolation; the
// stronger guarantee is that no Workers build contains a live code path or a settlement URL.

export class NetworkRefusedError extends Error {
  readonly code = "NETWORK_REFUSED";
}

const GUARDED = Symbol.for("payg.cf.fetchGuard");

/** Idempotent. Pure assignment: no I/O, no randomness, so it is allowed at module scope (CF-0 F-1). */
export function installFetchGuard(): void {
  const g = globalThis as any;
  if (g.fetch?.[GUARDED]) return;
  const refuse = async (input: unknown) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : ((input as Request)?.url ?? String(input));
    throw new NetworkRefusedError(`NETWORK_REFUSED: outbound fetch is not allowed in a PAYG Worker (${url.slice(0, 80)})`);
  };
  Object.defineProperty(refuse, GUARDED, { value: true });
  g.fetch = refuse;
}

/** Configuration that must never reach a Workers build (design §2.2, §3.6 condition 1). */
const SETTLEMENT_URL_KEYS = ["FACILITATOR_URL", "ALGOD_URL", "INDEXER_URL"];
const LIVE_KEYS = ["PROVIDER_LIVE_SETTLEMENT", "PROVIDER_LIVE_ACK", "PAYG_LIVE_ACK", "PAYG_KEYSTORE_PATH"];

export class WorkersConfigError extends Error {
  constructor(
    readonly code: "SETTLEMENT_URL_NOT_ALLOWED" | "LIVE_MODE_NOT_AUTHORIZED",
    message: string,
  ) {
    super(message);
  }
}

/**
 * Fail closed on any URL-shaped settlement setting or live/TestNet setting in a Worker's env. The
 * Workers build settles only through the mock facilitator binding (MOCK only).
 */
export function assertMockOnlyEnv(env: Record<string, unknown>): void {
  for (const k of SETTLEMENT_URL_KEYS)
    if (env[k] !== undefined)
      throw new WorkersConfigError(
        "SETTLEMENT_URL_NOT_ALLOWED",
        `${k} is not allowed: Workers settle only through the FACILITATOR binding`,
      );
  for (const k of LIVE_KEYS)
    if (env[k] !== undefined)
      throw new WorkersConfigError("LIVE_MODE_NOT_AUTHORIZED", `${k} is not allowed: the Workers build is MOCK only`);
  if (env.PAYG_PAYMENT_MODE !== undefined && env.PAYG_PAYMENT_MODE !== "mock")
    throw new WorkersConfigError("LIVE_MODE_NOT_AUTHORIZED", "PAYG_PAYMENT_MODE must be mock (or unset) in a Workers build");
}

/** A JSON refusal for a Worker whose configuration was refused. Never echoes values. */
export function refusalResponse(e: unknown): Response {
  const code = (e as { code?: string })?.code ?? "CONFIG_INVALID";
  return Response.json({ error: code, message: "configuration refused" }, { status: 503 });
}
