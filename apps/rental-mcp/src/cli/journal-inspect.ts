// Read-only payment journal inspection (Task 010.1): `npm run mcp:journal`.
//   PAYG_MCP_HOME (or PAYG_RENTAL_HOME) and PAYG_PROVIDER_URL select the journal.
// Prints one JSON document: every payment's public status (ids, state, amount, txId, reason) and
// its state history. Task 011.0: the document carries the mode marker ("MOCK": the only runtime
// mode until Gate E1) and each payment says whether it was signed by the mock signer; a mock txId
// is a mock settlement id, not chain evidence. Signed bytes, keys, renterKeys and tokens are never printed. Never modifies the journal.
import { isAbsolute } from "node:path";
import { normalizeProviderUrl } from "../config.ts";
import { PaymentJournal, publicStatus } from "../payments/index.ts";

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
  // a payment never signed has no settlement at all; one signed by the mock signer is simulated
  settlement: !p.signature ? "none" : p.signature.signerId === "mock-ephemeral" ? "mock" : "unlabeled",
  history: p.history.map((h) => ({ state: h.state, at: h.at, note: h.note })),
}));
process.stdout.write(`${JSON.stringify({ mode: "MOCK", providerUrl: data?.providerUrl ?? null, payments }, null, 2)}\n`);
