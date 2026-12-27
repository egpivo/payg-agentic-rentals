// Provider-side adapters for the mock facilitator RPC (Task 015 CF-2, design §2.1, D-5(a)): the
// provider's unchanged PaymentGateway and Reconciler talk to `FacilitatorClient` and `ChainClient`
// interfaces; on Workers both are backed by RPC calls on the FACILITATOR service binding (no URL,
// no HTTP route). The tenant is fixed per adapter: a provider only ever reaches its own tenant's
// MockFacilitatorDO.
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SettleResponse, SupportedResponse, VerifyResponse } from "@x402/core/types";
import type { ChainClient, TxLookup } from "../../rental-server/src/chain.ts";

/** The RPC surface of the payg-mock-facilitator default entrypoint (mock-facilitator-worker.ts). */
export interface FacilitatorRpc {
  supported(tenant: string): Promise<SupportedResponse>;
  verify(tenant: string, body: { paymentPayload: unknown; paymentRequirements: unknown }): Promise<VerifyResponse>;
  settle(tenant: string, body: { paymentPayload: unknown; paymentRequirements: unknown }): Promise<SettleResponse>;
  lookup(tenant: string, txId: string): Promise<TxLookup>;
  /** CF-3: the mock algod's suggested-params answer (the composite's MOCK payer, component-payer.ts). */
  params(tenant: string): Promise<{ lastRound: number }>;
}

/** RPC arguments must be structured-cloneable: drop class instances/functions by a JSON round trip. */
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v));

export class RpcFacilitatorClient implements FacilitatorClient {
  constructor(
    private readonly rpc: FacilitatorRpc,
    private readonly tenant: string,
  ) {}
  getSupported(): Promise<SupportedResponse> {
    return this.rpc.supported(this.tenant);
  }
  verify(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements): Promise<VerifyResponse> {
    return this.rpc.verify(this.tenant, plain({ paymentPayload, paymentRequirements }));
  }
  settle(paymentPayload: PaymentPayload, paymentRequirements: PaymentRequirements): Promise<SettleResponse> {
    return this.rpc.settle(this.tenant, plain({ paymentPayload, paymentRequirements }));
  }
}

export class RpcChainClient implements ChainClient {
  constructor(
    private readonly rpc: FacilitatorRpc,
    private readonly tenant: string,
  ) {}
  async lookup(txId: string): Promise<TxLookup> {
    try {
      return await this.rpc.lookup(this.tenant, txId);
    } catch (e) {
      // Transport failure is never evidence of anything (same as AlgorandChainClient).
      return { status: "error", reason: `rpc_error:${(e as Error).message}`.slice(0, 200) };
    }
  }
}
