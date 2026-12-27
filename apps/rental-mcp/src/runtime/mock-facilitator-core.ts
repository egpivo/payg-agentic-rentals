// Runtime-neutral core of the MOCK facilitator (Task 015 CF-2): the payment check and the mock
// constants, shared by the Node loopback server (`mock-facilitator.ts`, unchanged behaviour) and the
// Workers `MockFacilitatorDO` (`apps/cloudflare`). No `node:http`/`node:fs`, no module-scope
// randomness (CF-0 F-1), and only the specific payment module it needs, never `payments/index.ts`
// (CF-0 F-2: keeps the live and key-handling payment modules out of Workers bundles).
//
// Verification is real, not a stub: the payment transaction in the x402 paymentGroup must be a
// canonical single-signature axfer on the pinned (TestNet-identifier) genesis, with a valid
// Ed25519 signature by its sender, paying exactly the required asset/amount to the required payTo.
import { createHash } from "node:crypto";
import { decodeSignedTransaction } from "@algorandfoundation/algokit-utils/transact";
import { verifyAlgorandSignature } from "../payments/algorand.ts";
import { MOCK_GENESIS_HASH_B64, MOCK_NETWORK } from "./mock-constants.ts";

/** Fee payer advertised in /supported (random-derived address; no key exists for it here). */
export const MOCK_FEE_PAYER = "ZMFK2OI7ZBD2U27ISERZC4S6LKM6WMFJPZQ4MYNJDZ2VNBNMBA67RA22AA";
export const MOCK_FIRST_ROUND = 2_000_000;

export interface MockSettlement {
  seq: number;
  txId: string;
  payer: string;
  receiver: string;
  assetId: string;
  amount: string;
  confirmedRound: number;
  roundTime: number;
  /** sha256 of the base64 signed payment transaction exactly as received (byte-identity evidence). */
  signedTxnSha256: string;
}

export type MockPaymentCheck =
  { ok: true; s: Omit<MockSettlement, "seq" | "confirmedRound" | "roundTime"> } | { ok: false; reason: string };

/** The facilitator's /supported answer (one exact-scheme kind on the mock network). */
export const mockSupported = () => ({
  kinds: [{ x402Version: 2, scheme: "exact", network: MOCK_NETWORK, extra: { feePayer: MOCK_FEE_PAYER } }],
  extensions: [] as string[],
  signers: {} as Record<string, string[]>,
});

/** Verify a `{ paymentPayload, paymentRequirements }` body (the facilitator's verify/settle input). */
export function checkPayment(body: any): MockPaymentCheck {
  const p = body?.paymentPayload;
  const req = body?.paymentRequirements;
  const inner = p?.payload;
  if (!p || !req || !inner || !Array.isArray(inner.paymentGroup)) return { ok: false, reason: "invalid_payload" };
  if (p.x402Version !== 2 || req.network !== MOCK_NETWORK || p.accepted?.network !== MOCK_NETWORK)
    return { ok: false, reason: "invalid_network" };
  const i = inner.paymentIndex;
  if (!Number.isInteger(i) || i < 0 || i >= inner.paymentGroup.length) return { ok: false, reason: "invalid_payload" };
  let s: ReturnType<typeof decodeSignedTransaction>;
  try {
    s = decodeSignedTransaction(new Uint8Array(Buffer.from(String(inner.paymentGroup[i]), "base64")));
  } catch {
    return { ok: false, reason: "invalid_transaction" };
  }
  const t = s.txn;
  if (s.sig?.length !== 64 || s.msig || s.lsig || s.authAddress) return { ok: false, reason: "invalid_signature_form" };
  if (!t.genesisHash || Buffer.from(t.genesisHash).toString("base64") !== MOCK_GENESIS_HASH_B64)
    return { ok: false, reason: "invalid_network" };
  const at = t.assetTransfer;
  if (t.type !== "axfer" || !at || t.rekeyTo || at.closeRemainderTo || at.assetSender) return { ok: false, reason: "invalid_transaction" };
  if (!verifyAlgorandSignature(t, s.sig as Uint8Array)) return { ok: false, reason: "invalid_signature" };
  if (at.receiver.toString() !== req.payTo) return { ok: false, reason: "wrong_receiver" };
  if (at.assetId.toString() !== String(req.asset)) return { ok: false, reason: "wrong_asset" };
  if (at.amount.toString() !== String(req.amount)) return { ok: false, reason: "wrong_amount" };
  return {
    ok: true,
    s: {
      signedTxnSha256: createHash("sha256").update(String(inner.paymentGroup[i])).digest("hex"),
      txId: t.txId(),
      payer: t.sender.toString(),
      receiver: at.receiver.toString(),
      assetId: at.assetId.toString(),
      amount: at.amount.toString(),
    },
  };
}
