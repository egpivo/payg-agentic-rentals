// Shared HTTP helper for the live network adapters (Task 005.7). Every request has an explicit,
// caller-supplied timeout (no default), never follows redirects (a redirect is a failure: the
// configured endpoint is the only one trusted), and never logs headers or bodies.
// fetch is injectable so tests run against local mocks only.

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type LiveHttpErrorCode = "TIMEOUT" | "NETWORK" | "REDIRECT" | "BAD_JSON" | "CONFIG";
export class LiveHttpError extends Error {
  override readonly name = "LiveHttpError";
  constructor(
    readonly code: LiveHttpErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface HttpConfig {
  baseUrl: string;
  timeoutMs: number;
  fetchImpl?: FetchLike;
}

/** Validate a base URL: https only, except http on a loopback host (local mocks/tests). */
export function checkBaseUrl(raw: string, what: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new LiveHttpError("CONFIG", `${what} URL is invalid`);
  }
  const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    throw new LiveHttpError("CONFIG", `${what} URL must be https (http only on loopback)`);
  }
  if (u.username || u.password || u.search || u.hash)
    throw new LiveHttpError("CONFIG", `${what} URL must not carry credentials, query or fragment`);
  return u.toString().replace(/\/+$/, "");
}

export function checkTimeout(ms: unknown, what: string): number {
  if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 1 || ms > 120_000) {
    throw new LiveHttpError("CONFIG", `${what} timeoutMs must be an explicit integer in [1, 120000]`);
  }
  return ms;
}

export interface JsonResponse {
  status: number;
  body: unknown;
  headers: Headers;
}

/** One request. Throws LiveHttpError on timeout / network failure / redirect; non-2xx is returned. */
export async function requestJson(
  fetchImpl: FetchLike,
  url: string,
  timeoutMs: number,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<JsonResponse> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: init.method ?? "GET",
      headers: init.headers,
      body: init.body,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const n = (e as Error)?.name;
    if (n === "TimeoutError" || n === "AbortError") throw new LiveHttpError("TIMEOUT", "request timed out");
    throw new LiveHttpError("NETWORK", "request failed");
  }
  if (res.status >= 300 && res.status < 400) throw new LiveHttpError("REDIRECT", "redirects are refused");
  let text: string;
  try {
    text = await res.text();
  } catch (e) {
    const n = (e as Error)?.name;
    if (n === "TimeoutError" || n === "AbortError") throw new LiveHttpError("TIMEOUT", "response timed out");
    throw new LiveHttpError("NETWORK", "response body failed");
  }
  let body: unknown = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: res.status, body, headers: res.headers };
}

export const defaultFetch: FetchLike = (url, init) => fetch(url, init);

const ROUND = /^(0|[1-9][0-9]{0,19})$/;
/** Non-negative integer from JSON (number within safe range, or a canonical decimal string). */
export function asUint(v: unknown): bigint | null {
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : null;
  if (typeof v === "string" && ROUND.test(v)) return BigInt(v);
  return null;
}
