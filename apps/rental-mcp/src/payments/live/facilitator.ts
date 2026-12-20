// x402 facilitator client (Task 005.7, component 5): the interface the Phase 0 flow uses
// (@x402/core FacilitatorClient: verify / settle) and a minimal HTTP adapter with the same wire
// format as @x402/core HTTPFacilitatorClient:
//   POST {facilitator}/verify  {x402Version, paymentPayload, paymentRequirements} → {isValid, invalidReason?, payer?}
//   POST {facilitator}/settle  {x402Version, paymentPayload, paymentRequirements} → {success, transaction, network, errorReason?}
// Rules: explicit timeout; settle is called at most once per call and never retried here; a
// settle answer counts as settled ONLY when success === true AND transaction === the expected txId;
// every other answer (timeout, non-200, success:false, other txId) is "unknown" (the broadcast may
// or may not have happened; chain evidence decides). Only Algorand TestNet payloads are accepted.

import { TESTNET_CAIP2 } from "../keystore.ts";
import type { X402AvmPaymentPayload } from "../provider-submitter.ts";
import { checkBaseUrl, checkTimeout, defaultFetch, type FetchLike, LiveHttpError, requestJson } from "./http.ts";

export interface X402Requirements {
  scheme: "exact";
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}
export type VerifyResult =
  { kind: "valid"; payer: string | null } | { kind: "invalid"; reason: string } | { kind: "unknown"; reason: string };
export type SettleResult = { kind: "settled"; txId: string } | { kind: "unknown"; reason: string };

export interface FacilitatorClientLike {
  verify(payload: X402AvmPaymentPayload, req: X402Requirements): Promise<VerifyResult>;
  settle(payload: X402AvmPaymentPayload, req: X402Requirements, expectedTxId: string): Promise<SettleResult>;
}

export interface FacilitatorConfig {
  facilitatorUrl: string;
  timeoutMs: number;
  fetchImpl?: FetchLike;
}

const short = (s: unknown) => (typeof s === "string" ? s.replace(/[^A-Za-z0-9_:.-]/g, "").slice(0, 64) : "unspecified");

export class HttpFacilitatorAdapter implements FacilitatorClientLike {
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(cfg: FacilitatorConfig) {
    this.url = checkBaseUrl(cfg.facilitatorUrl, "facilitator");
    this.timeoutMs = checkTimeout(cfg.timeoutMs, "facilitator");
    this.fetchImpl = cfg.fetchImpl ?? defaultFetch;
  }

  private check(payload: X402AvmPaymentPayload, req: X402Requirements) {
    if (payload?.x402Version !== 2) throw new Error("only x402 v2 payloads");
    if (payload.accepted?.network !== TESTNET_CAIP2 || req?.network !== TESTNET_CAIP2)
      throw new Error("only Algorand TestNet is supported");
  }

  private post(path: string, payload: X402AvmPaymentPayload, req: X402Requirements) {
    return requestJson(this.fetchImpl, `${this.url}${path}`, this.timeoutMs, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x402Version: payload.x402Version, paymentPayload: payload, paymentRequirements: req }),
    });
  }

  async verify(payload: X402AvmPaymentPayload, req: X402Requirements): Promise<VerifyResult> {
    this.check(payload, req);
    try {
      const r = await this.post("/verify", payload, req);
      const b = r.body as any;
      if (r.status !== 200 || typeof b?.isValid !== "boolean") return { kind: "unknown", reason: `verify_http_${r.status}` };
      return b.isValid
        ? { kind: "valid", payer: typeof b.payer === "string" ? b.payer : null }
        : { kind: "invalid", reason: short(b.invalidReason) };
    } catch (e) {
      return { kind: "unknown", reason: e instanceof LiveHttpError ? `verify_${e.code.toLowerCase()}` : "verify_error" };
    }
  }

  async settle(payload: X402AvmPaymentPayload, req: X402Requirements, expectedTxId: string): Promise<SettleResult> {
    this.check(payload, req);
    try {
      const r = await this.post("/settle", payload, req);
      const b = r.body as any;
      if (r.status !== 200) return { kind: "unknown", reason: `settle_http_${r.status}` };
      if (b?.success !== true) return { kind: "unknown", reason: `settle_not_success:${short(b?.errorReason)}` };
      if (b.transaction !== expectedTxId) return { kind: "unknown", reason: "settle_txid_mismatch" };
      if (b.network !== undefined && b.network !== TESTNET_CAIP2) return { kind: "unknown", reason: "settle_wrong_network" };
      return { kind: "settled", txId: expectedTxId };
    } catch (e) {
      return { kind: "unknown", reason: e instanceof LiveHttpError ? `settle_${e.code.toLowerCase()}` : "settle_error" };
    }
  }
}
