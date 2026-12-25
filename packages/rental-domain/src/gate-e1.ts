// Task 014A: the code-level lock of Gate E1 (TestNet live settlement).
//
// Live (TestNet) mode is refused unless the operator sets PAYG_LIVE_ACK to exactly GATE_E1_ACK.
// GATE_E1_ACK is derived from the SHA-256 of docs/operations/testnet-live-procedure.md, the
// procedure the owner approves; a test pins the constant to the document, so any change to the
// procedure changes the ack and needs a reviewed commit. This is a deliberate-act marker, not a
// secret: the real authority is the operator-held keystore passphrase, the funded TestNet account
// and the owner's spending policy. MainNet has no ack and is refused everywhere.

/** SHA-256 (hex) of docs/operations/testnet-live-procedure.md at the approved revision. */
export const GATE_E1_PROCEDURE_SHA256 = "a6326a579e12b248a5ba39a55bf842c1893f3f88b7416e6d1c798d2418065813";
/** The value PAYG_LIVE_ACK / PROVIDER_LIVE_ACK must carry. */
export const GATE_E1_ACK = `gate-e1:testnet:${GATE_E1_PROCEDURE_SHA256.slice(0, 16)}`;

export type LiveAckResult = { ok: true } | { ok: false; code: "LIVE_ACK_REQUIRED" | "LIVE_ACK_MISMATCH" };

export function checkLiveAck(raw: string | undefined): LiveAckResult {
  const v = raw?.trim();
  if (!v) return { ok: false, code: "LIVE_ACK_REQUIRED" };
  return v === GATE_E1_ACK ? { ok: true } : { ok: false, code: "LIVE_ACK_MISMATCH" };
}
