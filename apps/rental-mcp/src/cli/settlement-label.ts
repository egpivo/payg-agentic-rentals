// Task 011.0 (PR #22 final review): the per-payment `settlement` label printed by `mcp:journal`.
// Pure function over a journal record; it reads the record only (apps/rental-mcp/src/payments/ is
// unchanged). Labels, decided from the actual record, never from names:
//   "mock"         state "confirmed" AND outcome CONFIRMED with provider evidence ("provider:<rentalId>",
//                  written only when the provider reported this exact txId confirmed — the provider
//                  confirms only after its mock-ledger lookup matched) AND signed by a mock signer.
//                  Mock signers: the Node runtime's ephemeral key ("mock-ephemeral") and, Task 015
//                  CF-4/CF-5, the hosted MCP's persistent, sealed, never-funded per-renter MOCK key
//                  ("mock-persistent", runtime/persistent-mock-signing.ts; D-2 decided with conditions).
//   "mock_pending" signed by the mock signer, outcome open (signed / submitted / unknown). NOT settled.
//   "none"         nothing settled: never signed (proposed / authorized), or rejected (policy denial,
//                  or a definitive refusal after signing). Never implies a settlement.
//   "unlabeled"    signed by any other signer (e.g. a historical non-mock record). Never presented as
//                  verified chain evidence: this tool shows no round and no explorer link for any record.
// A record matching none of the above (e.g. a confirmed record without provider evidence) is
// "unlabeled" too: it is never upgraded to "mock".
//   Task 014A (TestNet, keystore signer "keystore:<address>"):
//   "testnet"         state "confirmed", outcome CONFIRMED with provider evidence, AND the caller
//                     independently observed the txId on the TestNet indexer (chainPresent === true).
//   "testnet_pending" keystore-signed but not (yet) all of the above: open outcome, or confirmed by
//                     the provider without an independent chain observation. NEVER a settlement.
export type SettlementLabel = "mock" | "mock_pending" | "testnet" | "testnet_pending" | "none" | "unlabeled";
export const KEYSTORE_SIGNER_PREFIX = "keystore:";
/** Task 014A: was this record signed by an operator keystore (TestNet), judged from the record only? */
export const isTestnetSigned = (sig: { signerId?: string | null } | null | undefined) =>
  !!sig?.signerId?.startsWith(KEYSTORE_SIGNER_PREFIX);

export const MOCK_SIGNER_ID = "mock-ephemeral";
/** Task 015 CF-4/CF-5: the signer id of PersistentMockSigningBackend (hosted MCP, MOCK only). */
export const PERSISTENT_MOCK_SIGNER_ID = "mock-persistent";
const MOCK_SIGNER_IDS: ReadonlySet<string> = new Set([MOCK_SIGNER_ID, PERSISTENT_MOCK_SIGNER_ID]);

export interface LabelInput {
  state: string;
  signature?: { signerId?: string | null } | null;
  outcome?: { code?: string | null; evidence?: string | null } | null;
  /** Task 014A: the txId was observed present on the TestNet indexer by this reader (never assumed). */
  chainPresent?: boolean;
}

export function settlementLabel(p: LabelInput): SettlementLabel {
  if (p.state === "rejected") return "none";
  if (!p.signature) return "none"; // proposed / authorized: nothing was signed
  const providerConfirmed = p.state === "confirmed" && p.outcome?.code === "CONFIRMED" && /^provider:\S+$/.test(p.outcome.evidence ?? "");
  if (p.signature.signerId?.startsWith(KEYSTORE_SIGNER_PREFIX)) {
    if (providerConfirmed && p.chainPresent === true) return "testnet";
    if (["signed", "submitted", "unknown", "confirmed"].includes(p.state)) return "testnet_pending";
    return "unlabeled";
  }
  if (!MOCK_SIGNER_IDS.has(p.signature.signerId ?? "")) return "unlabeled";
  if (["signed", "submitted", "unknown"].includes(p.state)) return "mock_pending";
  if (p.state === "confirmed" && p.outcome?.code === "CONFIRMED" && /^provider:\S+$/.test(p.outcome.evidence ?? "")) return "mock";
  return "unlabeled";
}
