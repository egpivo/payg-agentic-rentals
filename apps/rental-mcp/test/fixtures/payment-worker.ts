// Child process for payment restart tests. Mocks only.
//   <mode> <home> <ledgerFile> <signLog>
//   pay-crash   submit reaches the ledger, prints SUBMITTED, then hangs (parent SIGKILLs it)
//   pay-lost    submit reaches the ledger, then times out (response lost); exits normally
//   pay-timeout submit times out before reaching the ledger; exits normally
//   recover     recoverAll(); prints the statuses as JSON
//   pay-gated   the backend prints SIGNING and blocks until a line arrives on stdin (a
//               deterministic barrier controlled by the parent), then signs
//   pay-signed-crash  the backend completes the signature, prints SIGNED, then hangs (parent
//               SIGKILLs it): the process dies after backend invocation, result never persisted
//   pay-ambiguous     the backend completes the signature, then its response is lost (throws)
//   resolve-noack     resolution without owner confirmation (must be refused)
//   resolve-reauth    resolution with confirmation + evidence, disposition "reauthorize"
//   resolve     owner resolution of an unfinished signing claim

import { once } from "node:events";
import { appendFileSync } from "node:fs";
import { MockSigningBackend, type SigningRequest } from "../../src/payments/index.ts";
import { intent, MockSignerAudit, MockSubmitter, makeCoordinator, NOW } from "../payment-fixtures.ts";

const [mode, home, ledgerFile, signLog] = process.argv.slice(2);

class LoggedBackend extends MockSigningBackend {
  override async sign(req: SigningRequest) {
    const i = req.intent;
    appendFileSync(signLog, `${process.pid} ${i.paymentId}\n`);
    if (mode === "pay-gated") {
      process.stdout.write("SIGNING\n");
      await once(process.stdin, "data");
      process.stdin.destroy(); // do not keep the event loop alive
    }
    const out = await super.sign(req);
    appendFileSync(`${signLog}.produced`, `${process.pid} ${i.paymentId} ${out.txId}\n`); // a signature now exists
    if (mode === "pay-signed-crash") {
      process.stdout.write("SIGNED\n");
      await new Promise(() => {}); // never returns; parent kills us
    }
    if (mode === "pay-ambiguous") throw Object.assign(new Error("response lost"), { name: "TimeoutError" });
    return out;
  }
}
const sub = new MockSubmitter(ledgerFile);
const timeout = () => Object.assign(new Error("timed out"), { name: "TimeoutError" });
if (mode === "pay-crash") {
  sub.queue.push(async (req) => {
    sub.record(req.txId);
    process.stdout.write("SUBMITTED\n");
    return new Promise(() => {}); // never answers
  });
} else if (mode === "pay-lost") {
  sub.queue.push(async (req) => {
    sub.record(req.txId);
    throw timeout();
  });
} else if (mode === "pay-timeout") {
  sub.queue.push(async () => {
    throw timeout();
  });
}
// Signer audit from the shared file of signatures actually produced by any process.
const signerAudit = new MockSignerAudit({ producedFile: `${signLog}.produced` });
const { coordinator } = makeCoordinator({
  home,
  backend: new LoggedBackend(), // the run's ephemeral test key (inherited seed; Task 005.4.1)
  submitter: sub,
  now: () => NOW,
  signerAudit,
});

if (mode === "resolve-noack" || mode === "resolve-reauth") {
  const ack =
    mode === "resolve-noack"
      ? { evidence: "signer-audit:0001", disposition: "reauthorize" } // no owner statement
      : { ownerConfirmsNoSignatureExists: true, evidence: "signer-audit:0002", disposition: "reauthorize" };
  const out = await coordinator.resolveSigningClaim(intent().paymentId, ack as never).catch((e) => ({ code: e.code }));
  process.stdout.write(JSON.stringify(out));
} else if (mode === "resolve") {
  const out = await coordinator
    .resolveSigningClaim(intent().paymentId, {
      ownerAcknowledgesSignatureMayExist: true,
      evidence: "signer-audit:0001",
      disposition: "abandon",
    })
    .catch((e) => ({ code: e.code }));
  process.stdout.write(JSON.stringify(out));
} else if (mode === "recover") {
  const out = await coordinator.recoverAll().catch((e) => ({ code: e.code }));
  process.stdout.write(JSON.stringify(out));
} else {
  const r = await coordinator.pay(intent()).catch((e) => ({ code: e.code }));
  process.stdout.write(JSON.stringify(r));
}
