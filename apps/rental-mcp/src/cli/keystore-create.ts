// Operator CLI (Task 005.5, module 6): create an encrypted TestNet keystore from a FRESHLY
// generated key and print ONLY its public address.
//
//   node --import tsx apps/rental-mcp/src/cli/keystore-create.ts --out <path> [--passphrase-fd N]
//
// The passphrase comes from an interactive no-echo prompt (entered twice) or from a file
// descriptor the operator opened (`--passphrase-fd 3 3<file`, or 0 for a pipe). There is no
// env-var or argv passphrase option. Refuses to overwrite. Never prints, logs or returns the key.
// No network, no funding, no transactions: the address is unfunded until the owner acts (Gate E1).
import { randomBytes } from "node:crypto";
import { encryptSeed, KeystoreError, SCRYPT_DEFAULT, writeKeystoreFile } from "../payments/keystore.ts";
import { promptPassphrase, readPassphraseFromFd } from "../payments/unlock.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const out = arg("--out");
  if (!out) {
    process.stderr.write("usage: keystore-create --out <path> [--passphrase-fd N]\n");
    return 2;
  }
  if (process.argv.some((a) => /^--pass(phrase)?(=|$)/.test(a))) {
    process.stderr.write("refused: passphrases are never accepted on the command line\n");
    return 2;
  }
  const fdArg = arg("--passphrase-fd");
  // Test-only cost reduction; the floor is enforced by the keystore module (2^14).
  const nArg = arg("--scrypt-log2n");
  const N = nArg ? 2 ** Number(nArg) : SCRYPT_DEFAULT.N;
  let pass: Buffer | null = null;
  const seed = randomBytes(32);
  try {
    if (fdArg !== undefined) {
      pass = readPassphraseFromFd(Number(fdArg));
    } else {
      pass = await promptPassphrase("New keystore passphrase: ");
      const again = await promptPassphrase("Repeat passphrase: ");
      const same = again.equals(pass);
      again.fill(0);
      if (!same) {
        process.stderr.write("refused: passphrases differ\n");
        return 1;
      }
    }
    const ks = await encryptSeed(seed, pass, { N });
    writeKeystoreFile(out, ks);
    process.stdout.write(`${JSON.stringify({ address: ks.address, network: ks.network })}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`error: ${e instanceof KeystoreError ? `${e.code}: ${e.message}` : "keystore creation failed"}\n`);
    return 1;
  } finally {
    seed.fill(0);
    pass?.fill(0);
  }
}

main().then((code) => {
  process.exitCode = code;
});
