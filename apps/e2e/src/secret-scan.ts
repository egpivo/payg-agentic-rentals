// Task 010.2: static secret scan for committed demo artifacts (docs/demo/). The run itself also
// checks its transcript against the real secret values of that run; this scan needs no run and
// catches the SHAPES of secrets: signed transaction bytes (long base64), access tokens, renterKeys,
// private keys, introspection secrets, payment headers. Hashes (64 hex) and txIds (52 base32) are fine.
const SECRET_FIELDS =
  /"(accessToken|access_token|renterKey|renter_key|signedTxnB64|signedTxn|paymentHeader|payment_header|privateKey|private_key|secret|introspectSecret|keyB64|key_b64|mnemonic|PAYMENT-SIGNATURE|payment-signature|X-Renter-Key|x-renter-key|Authorization|authorization)"\s*:\s*"([^"]*)"/g;
const ALLOWED_VALUES = new Set(["stored_locally", "", "[REDACTED]", "[redacted]"]);

export function scanArtifact(text: string): string[] {
  const findings: string[] = [];
  for (const m of text.matchAll(SECRET_FIELDS)) if (!ALLOWED_VALUES.has(m[2])) findings.push(`field ${m[1]} carries a value`);
  // base64 runs of 80+ chars: signed transactions, payment payloads, key material.
  for (const m of text.matchAll(/[A-Za-z0-9+/_-]{80,}={0,2}/g)) findings.push(`long base64-like value (${m[0].length} chars)`);
  // 48-hex (the demo's random secrets) or 32+ byte hex that is not a sha256 (64) digest. Payment ids
  // (act-<40 hex of sha256(rentalId)>) are public identifiers.
  for (const m of text.matchAll(/(?<!act-)\b[0-9a-f]{32,}\b/g)) if (m[0].length !== 64) findings.push(`hex value of ${m[0].length} chars`);
  if (/Bearer\s+\S{16,}/.test(text)) findings.push("bearer token");
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) findings.push("PEM private key");
  return findings;
}
