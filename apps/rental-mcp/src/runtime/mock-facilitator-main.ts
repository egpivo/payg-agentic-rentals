// `npm run start:mock-facilitator` (Task 010.1): loopback mock facilitator + algod + indexer.
//   MOCK_FACILITATOR_PORT      port on 127.0.0.1 (default 8410; 0 = any free port)
//   MOCK_FACILITATOR_EVIDENCE  optional append-only JSONL evidence file
//   MOCK_FACILITATOR_RESTORE=1 rebuild the mock ledger from MOCK_FACILITATOR_EVIDENCE on start
//                              (CF-6a persistent demo; MOCK records only)
//   MOCK_FACILITATOR_HOLD_SETTLE=1  DRILL ONLY: park each settle until POST /_mock/release-settle
//                                   (prints {"event":"mock_facilitator.settle_held","txId":...})
//   POST /_mock/hold-next-settle {"count":N}  DRILL ONLY (Task 010.2): hold just the next N settles
// Binds 127.0.0.1 only. Prints one ready line: {"event":"mock_facilitator.start","url":...}.
import { startMockFacilitator } from "./mock-facilitator.ts";

const raw = process.env.MOCK_FACILITATOR_PORT ?? "8410";
const port = Number(raw);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  process.stderr.write(`${JSON.stringify({ event: "mock_facilitator.config_invalid", code: "PORT_INVALID" })}\n`);
  process.exit(2);
}
const f = await startMockFacilitator({
  port,
  evidenceFile: process.env.MOCK_FACILITATOR_EVIDENCE || undefined,
  restoreFromEvidence: process.env.MOCK_FACILITATOR_RESTORE === "1",
  holdSettle: process.env.MOCK_FACILITATOR_HOLD_SETTLE === "1",
  onHeld: (txId) =>
    process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event: "mock_facilitator.settle_held", txId })}\n`),
});
process.stdout.write(
  `${JSON.stringify({ t: new Date().toISOString(), event: "mock_facilitator.start", url: f.url, mode: "mock", restored: f.restored })}\n`,
);
const stop = () => void f.close().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
