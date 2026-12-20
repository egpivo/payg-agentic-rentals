// Operator CLI (Task 005.7): opt a keystore account in to TestNet USDC (ASA 10458941).
//
//   node --import tsx apps/rental-mcp/src/cli/usdc-optin.ts --i-have-gate-e1-approval \
//     --keystore <path> --confirm-address <ADDR> --algod <https URL> --timeout-ms <ms> \
//     --journal-home <dir> [--passphrase-fd N]
//
// REFUSES (exit 2, before reading any file or touching the network) unless the explicit Gate E1
// approval flag and every argument are present. Passphrase: no-echo prompt or operator fd only.
// TestNet only (genesis verified from algod); MainNet refused. PR #10: the opt-in is an
// `asset_optin` intent driven through PaymentCoordinator → GuardedSigner → KeystoreSigningBackend
// with a durable journal in --journal-home; a re-run recovers the journaled attempt (same signed
// bytes) and never signs again. This file never calls signMessage.
// Never run by tests or CI against a network (tests use a local mock algod via runUsdcOptIn).
import { AlgodChainParamsSource } from "../payments/live/algod-params.ts";
import { AlgodOptInSubmitter, lockingKeystoreBackend, runUsdcOptIn } from "../payments/live/optin-run.ts";
import { UsdcAccountReadiness } from "../payments/live/usdc-account.ts";
import { promptPassphrase, readPassphraseFromFd, unlockKeystore } from "../payments/unlock.ts";

const APPROVAL_FLAG = "--i-have-gate-e1-approval";
const arg = (n: string) => {
  const i = process.argv.indexOf(n);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

async function main(): Promise<number> {
  if (!process.argv.includes(APPROVAL_FLAG)) {
    process.stderr.write(`refused: live opt-in requires recorded Gate E1 approval and ${APPROVAL_FLAG}\n`);
    return 2;
  }
  if (process.argv.some((a) => /^--pass(phrase)?(=|$)/.test(a))) {
    process.stderr.write("refused: passphrases are never accepted on the command line\n");
    return 2;
  }
  const keystore = arg("--keystore");
  const confirm = arg("--confirm-address");
  const algod = arg("--algod");
  const timeoutMs = Number(arg("--timeout-ms"));
  const journalHome = arg("--journal-home");
  if (!keystore || !confirm || !algod || !Number.isInteger(timeoutMs) || !journalHome) {
    process.stderr.write("refused: --keystore, --confirm-address, --algod, --timeout-ms and --journal-home are all required\n");
    return 2;
  }
  const params = new AlgodChainParamsSource({ algodUrl: algod, timeoutMs, maxAnchorAgeSec: 60, maxFeePerByte: 0n });
  const readiness = new UsdcAccountReadiness({ algodUrl: algod, timeoutMs, params, feeReserve: 1000n });
  const fd = arg("--passphrase-fd");
  const pass = fd !== undefined ? readPassphraseFromFd(Number(fd)) : await promptPassphrase("Keystore passphrase: ");
  const key = await unlockKeystore(keystore, pass);
  if (key.address !== confirm) {
    key.lock();
    process.stderr.write("refused: keystore address differs from --confirm-address\n");
    return 2;
  }
  let out: Awaited<ReturnType<typeof runUsdcOptIn>>;
  try {
    out = await runUsdcOptIn({
      account: key.address,
      journalHome,
      backend: lockingKeystoreBackend(key),
      chain: params,
      readiness,
      submitter: new AlgodOptInSubmitter({ algodUrl: algod, timeoutMs }),
    });
  } finally {
    key.lock();
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return out.kind === "confirmed" || out.kind === "already_opted_in" ? 0 : 1;
}

main().then(
  (c) => process.exit(c),
  () => {
    process.stderr.write("failed\n");
    process.exit(1);
  },
);
