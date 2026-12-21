// Task 011.0 (PR #22 final review): the per-payment `settlement` label printed by `mcp:journal`.
// Pure function over a journal record; it reads the record only (apps/rental-mcp/src/payments/ is
// unchanged). Labels, decided from the actual record, never from names:
//   "mock"         state "confirmed" AND outcome CONFIRMED with provider evidence ("provider:<rentalId>",
//                  written only when the provider reported this exact txId confirmed — the provider
//                  confirms only after its mock-ledger lookup matched) AND signed by the mock signer.
//   "mock_pending" signed by the mock signer, outcome open (signed / submitted / unknown). NOT settled.
//   "none"         nothing settled: never signed (proposed / authorized), or rejected (policy denial,
//                  or a definitive refusal after signing). Never implies a settlement.
//   "unlabeled"    signed by any other signer (e.g. a historical non-mock record). Never presented as
//                  verified chain evidence: this tool shows no round and no explorer link for any record.
// A record matching none of the above (e.g. a confirmed record without provider evidence) is
// "unlabeled" too: it is never upgraded to "mock".
export type SettlementLabel = "mock" | "mock_pending" | "none" | "unlabeled";

export const MOCK_SIGNER_ID = "mock-ephemeral";

export interface LabelInput {
  state: string;
  signature?: { signerId?: string | null } | null;
  outcome?: { code?: string | null; evidence?: string | null } | null;
}

export function settlementLabel(p: LabelInput): SettlementLabel {
  if (p.state === "rejected") return "none";
  if (!p.signature) return "none"; // proposed / authorized: nothing was signed
  if (p.signature.signerId !== MOCK_SIGNER_ID) return "unlabeled";
  if (["signed", "submitted", "unknown"].includes(p.state)) return "mock_pending";
  if (p.state === "confirmed" && p.outcome?.code === "CONFIRMED" && /^provider:\S+$/.test(p.outcome.evidence ?? "")) return "mock";
  return "unlabeled";
}
