// Read-only payment journal inspection (Task 010.1): `npm run mcp:journal`.
//   PAYG_MCP_HOME (or PAYG_RENTAL_HOME) and PAYG_PROVIDER_URL select the journal.
// Prints one JSON document: every payment's public status (ids, state, amount, txId, reason) and
// its state history. Task 011.0: the document carries the mode marker ("MOCK": the only runtime
// mode until Gate E1) and each payment carries a `settlement` label (settlement-label.ts); a mock txId
// is a mock settlement id, not chain evidence. Signed bytes, keys, renterKeys and tokens are never printed. Never modifies the journal.
import { isAbsolute } from "node:path";
import { normalizeProviderUrl } from "../config.ts";
import { PaymentJournal, publicStatus } from "../payments/index.ts";
import { KEYSTORE_SIGNER_PREFIX, settlementLabel } from "./settlement-label.ts";

const home = process.env.PAYG_MCP_HOME?.trim() || process.env.PAYG_RENTAL_HOME?.trim();
const provider = process.env.PAYG_PROVIDER_URL;
if (!home || !isAbsolute(home) || !provider) {
  process.stderr.write("usage: PAYG_MCP_HOME=<abs dir> PAYG_PROVIDER_URL=<url> npm run mcp:journal\n");
  process.exit(2);
}
const journal = new PaymentJournal(home, normalizeProviderUrl(provider));
const data = await journal.readExisting();
const payments = (data?.payments ?? []).map((p) => ({
  ...publicStatus(p),
  signerId: p.signature?.signerId ?? null,
  // Task 011.0: see settlement-label.ts for the exact semantics ("mock" needs confirmed provider evidence)
  settlement: settlementLabel(p),
  history: p.history.map((h) => ({ state: h.state, at: h.at, note: h.note })),
}));
// Task 014A: the marker comes from the records' signers, never assumed. This offline CLI does not
// query the chain, so a keystore-signed payment is at most "testnet_pending" here; the "testnet"
// label needs the reader's independent indexer check (get_payment_evidence / dashboard).
const live = payments.filter((p) => p.signerId?.startsWith(KEYSTORE_SIGNER_PREFIX)).length;
const mode = live === 0 ? "MOCK" : live === payments.filter((p) => p.signerId !== null).length ? "TESTNET" : "MIXED";
process.stdout.write(`${JSON.stringify({ mode, providerUrl: data?.providerUrl ?? null, payments }, null, 2)}\n`);
