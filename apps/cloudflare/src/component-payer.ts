// The composite's MOCK component payer on Workers (Task 015 CF-3, design §2.3, §4.2). Same contract
// as the Node `MockComponentPayer` (composite-provider/src/settlement.ts): it signs exactly the
// quoted payTo/amount with the composite's never-funded MOCK key (persisted sealed in its
// CompositeDO, as on Node) through the stock x402 client, and refuses anything else.
//
// The only difference is where suggested params come from. On Node the x402 client asks the mock
// algod over a loopback URL; a Worker has no URL to ask (every URL fetch is refused, design §2.2).
// Here the params come from the MOCK facilitator over RPC (`params(tenant)`, the same values the
// Node mock algod serves: pinned TestNet-identifier genesis, fee 0, min fee 1000, last round = the
// mock ledger's round) and are handed to the x402 client as a pre-filled cache of an AlgorandClient
// whose algod refuses every call. Nothing leaves the Worker; the only verifier is the mock
// facilitator.
import { AlgorandClient } from "@algorandfoundation/algokit-utils/algorand-client";
import { getTransactionId, toClientAvmSigner } from "@x402/avm";
import { ExactAvmScheme } from "@x402/avm/exact/client";
import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { type ComponentPayer, type PaymentIntent, PaymentMismatchError } from "../../composite-provider/src/settlement.ts";
import { MOCK_GENESIS_HASH_B64, MOCK_NETWORK } from "../../rental-mcp/src/runtime/mock-constants.ts";

/** What the mock algod's /v2/transactions/params would answer (see mock-facilitator-worker.ts). */
export interface MockParams {
  lastRound: number;
}

export type MockParamsSource = () => Promise<MockParams>;

/** The algod a Worker payer is given: refuses every call (params come from the cache only). */
const refusingAlgod = new Proxy(
  {},
  {
    get: (_t, prop) => {
      if (prop === "then") return undefined;
      return () => {
        throw new Error(`NETWORK_REFUSED: algod.${String(prop)} is not available in a PAYG Worker`);
      };
    },
  },
);

export class WorkersMockComponentPayer implements ComponentPayer {
  readonly mode = "mock" as const;
  readonly payer: string;
  private readonly signer: ReturnType<typeof toClientAvmSigner>;

  constructor(
    keyB64: string,
    private readonly params: MockParamsSource,
  ) {
    this.signer = toClientAvmSigner(keyB64);
    this.payer = this.signer.address;
  }

  private async client(): Promise<x402Client> {
    const { lastRound } = await this.params();
    if (!Number.isSafeInteger(lastRound) || lastRound <= 0) throw new Error("mock params: invalid round");
    const algorand = AlgorandClient.fromClients({ algod: refusingAlgod as never }).setSuggestedParamsCache(
      {
        flatFee: false,
        fee: 0n,
        firstValid: BigInt(lastRound),
        lastValid: BigInt(lastRound) + 1000n,
        genesisHash: new Uint8Array(Buffer.from(MOCK_GENESIS_HASH_B64, "base64")),
        genesisId: "testnet-v1.0",
        minFee: 1000n,
        consensusVersion: "mock",
      } as never,
      new Date(Date.now() + 60_000),
    );
    const scheme = new ExactAvmScheme(this.signer, { algorandClient: algorand as never });
    return x402Client.fromConfig({ schemes: [{ network: MOCK_NETWORK, client: scheme }] });
  }

  async pay(paymentRequiredHeader: string, expected: { payTo: string; amount: string }): Promise<PaymentIntent> {
    const pr = decodePaymentRequiredHeader(paymentRequiredHeader);
    const req = pr.accepts.find((a) => a.payTo === expected.payTo && a.amount === expected.amount);
    if (!req) throw new PaymentMismatchError("component 402 does not match the quoted payTo/amount");
    if (req.network !== MOCK_NETWORK) throw new PaymentMismatchError("component 402 is not on the mock network");
    const payload = await (await this.client()).createPaymentPayload({ ...pr, accepts: [req] });
    const inner = payload.payload as { paymentGroup: string[]; paymentIndex: number };
    const txId = getTransactionId(new Uint8Array(Buffer.from(inner.paymentGroup[inner.paymentIndex], "base64")));
    return { header: encodePaymentSignatureHeader(payload), txId };
  }
}
