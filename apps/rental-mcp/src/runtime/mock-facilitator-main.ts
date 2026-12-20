// `npm run start:mock-facilitator` (Task 010.1): loopback mock facilitator + algod + indexer.
//   MOCK_FACILITATOR_PORT      port on 127.0.0.1 (default 8410; 0 = any free port)
//   MOCK_FACILITATOR_EVIDENCE  optional append-only JSONL evidence file
// Binds 127.0.0.1 only. Prints one ready line: {"event":"mock_facilitator.start","url":...}.
import { startMockFacilitator } from "./mock-facilitator.ts";

const raw = process.env.MOCK_FACILITATOR_PORT ?? "8410";
const port = Number(raw);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  process.stderr.write(`${JSON.stringify({ event: "mock_facilitator.config_invalid", code: "PORT_INVALID" })}\n`);
  process.exit(2);
}
const f = await startMockFacilitator({ port, evidenceFile: process.env.MOCK_FACILITATOR_EVIDENCE || undefined });
process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event: "mock_facilitator.start", url: f.url, mode: "mock" })}\n`);
const stop = () => void f.close().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
