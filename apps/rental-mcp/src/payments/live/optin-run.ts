// Opt-in execution used ONLY by the operator CLI (cli/usdc-optin.ts) after Gate E1 approval.
// Order: verified TestNet chain view → readiness (funded, not yet opted in) → build → validate →
// sign with the operator-unlocked key → verify signature → lock key → ONE POST /v2/transactions.
// No retry, no rebuild, no re-sign: a failed or ambiguous submission is reported with its txId
// for the operator to check on chain.
import { decodeTransaction, encodeSignedTransaction } from "@algorandfoundation/algokit-utils/transact";
import { algorandSigningMessage, verifyAlgorandSignature } from "../algorand.ts";
import type { UnlockedKey } from "../unlock.ts";
import type { AlgodChainParamsSource } from "./algod-params.ts";
import { checkBaseUrl, checkTimeout, defaultFetch, type FetchLike } from "./http.ts";
import { buildUsdcOptIn, OptInError, type UsdcAccountReadiness, validateUsdcOptIn } from "./usdc-account.ts";

export type OptInOutcome =
  | { kind: "submitted"; txId: string }
  | { kind: "already_opted_in" }
  | { kind: "refused"; reason: string }
  | { kind: "unknown"; txId: string; reason: string };

export async function runUsdcOptIn(o: {
  key: UnlockedKey;
  params: AlgodChainParamsSource;
  readiness: UsdcAccountReadiness;
  algodUrl: string;
  timeoutMs: number;
  fetchImpl?: FetchLike;
}): Promise<OptInOutcome> {
  const address = o.key.address;
  try {
    const ready = await o.readiness.check(address, 0n);
    if (ready.status === "ready") return { kind: "already_opted_in" };
    if (ready.status === "unknown") return { kind: "refused", reason: `readiness_unknown:${ready.reason}` };
    if (!ready.reasons.includes("not_opted_in_usdc")) return { kind: "refused", reason: `not_ready:${ready.reasons.join(",")}` };
    if (ready.reasons.includes("account_not_funded")) return { kind: "refused", reason: "account_not_funded" };
    const view = await o.params.view();
    const { unsignedTxnB64, txId } = buildUsdcOptIn(address, view);
    validateUsdcOptIn(unsignedTxnB64, address);
    const txn = decodeTransaction(new Uint8Array(Buffer.from(unsignedTxnB64, "base64")));
    const sig = o.key.signMessage(algorandSigningMessage(txn));
    o.key.lock();
    if (!verifyAlgorandSignature(txn, sig)) return { kind: "refused", reason: "signature_self_check_failed" };
    const signed = encodeSignedTransaction({ txn, sig });
    const url = `${checkBaseUrl(o.algodUrl, "algod")}/v2/transactions`;
    let res: Response;
    try {
      res = await (o.fetchImpl ?? defaultFetch)(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-binary" },
        body: Buffer.from(signed),
        redirect: "manual",
        signal: AbortSignal.timeout(checkTimeout(o.timeoutMs, "algod")),
      });
    } catch {
      return { kind: "unknown", txId, reason: "submit_no_answer" };
    }
    const body = (await res.json().catch(() => null)) as { txId?: unknown } | null;
    if (res.status === 200 && body?.txId === txId) return { kind: "submitted", txId };
    return { kind: "unknown", txId, reason: `submit_http_${res.status}` };
  } catch (e) {
    if (e instanceof OptInError) return { kind: "refused", reason: e.message };
    return { kind: "refused", reason: `error:${(e as { code?: string }).code ?? "unexpected"}` };
  } finally {
    o.key.lock();
  }
}
