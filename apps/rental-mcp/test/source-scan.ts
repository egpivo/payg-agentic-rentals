// Task 014A (PR #39 review): static security scanner for the Gate A2 "no keystore exposure"
// invariant, now that live (TestNet) wiring legitimately references the keystore in exactly three
// files. Pure functions over source text so the same rules are applied to the real files AND to
// deliberately invalid fixtures (negative tests). Comments are stripped first: rules apply to code
// and string literals, which is what can carry or name a secret.

/** Remove block and line comments (keeps strings; a "//" inside a string literal is preserved). */
export function stripComments(src: string): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (quote) {
      out += c;
      if (c === "\\") {
        out += n ?? "";
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (c === "/" && n === "/") {
      const end = src.indexOf("\n", i);
      i = end < 0 ? src.length : end;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** Secret material that may never appear in configuration code (identifiers, fields or strings). */
export const SECRET_TERMS =
  /passphrase|passwd|password|mnemonic|seed[\s_-]?phrase|\bseeds?\b|private[\s_-]?key|secret[\s_-]?key|signing[\s_-]?key|raw[\s_-]?key|key[\s_-]?material|signMessage|signedTxnB64|KeystoreSigningBackend|unlockKeystore|readPassphraseFromFd|decryptSeed|ed25519KeyFromSeed|UnlockedKey/gi;

/** Environment-variable names that look like they carry a secret. PAYG_KEYSTORE (a path) is not one. */
export const SECRET_ENV_NAME = /PASS|PWD|SEED|MNEMONIC|PRIVATE|SECRET|SIGNING|(^|_)KEY($|_)|_SK($|_)/;

const envNames = (code: string) => [
  ...[...code.matchAll(/\benv\s*\.\s*([A-Za-z0-9_]+)/g)].map((m) => m[1]),
  ...[...code.matchAll(/\benv\s*\[\s*["'`]([^"'`]+)["'`]\s*\]/g)].map((m) => m[1]),
];

/** The ONLY environment variables config.ts may read. */
export const CONFIG_ENV = new Set([
  "PAYG_PAYMENT_MODE",
  "PAYG_LIVE_ACK",
  "PAYG_PROVIDER_URL",
  "PAYG_MCP_CAPABILITY",
  "PAYG_PAYER_ADDRESS",
  "PAYG_DEVICE_URL",
  "PAYG_MCP_HOME",
  "PAYG_RENTAL_HOME",
  "PAYG_HTTP_TIMEOUT_MS",
  "PAYG_RECOVER_ON_START",
  "PAYG_ALGOD_URL",
  "PAYG_INDEXER_URL",
  "PAYG_KEYSTORE",
  "PAYG_UNLOCK_FD",
  "PAYG_UNLOCK_FIFO",
]);

/** The ONLY keystore/unlock references config.ts may contain: env names, the path field, the channel descriptor, error codes. */
export const CONFIG_KEYSTORE_ALLOW = new Set([
  "PAYG_KEYSTORE",
  "PAYG_UNLOCK_FD",
  "PAYG_UNLOCK_FIFO",
  "keystorePath",
  "unlock",
  "keystore", // the noun inside two error messages ("path of the encrypted keystore", "the keystore's address")
  "KEYSTORE_PATH_REQUIRED",
  "UNLOCK_CHANNEL_REQUIRED",
  "UNLOCK_CHANNEL_AMBIGUOUS",
  "UNLOCK_FD_INVALID",
  "UNLOCK_FIFO_INVALID",
]);

const KEYSTORE_TOKEN = /[A-Za-z0-9_]*(?:keystore|unlock)[A-Za-z0-9_]*/gi;

/** config.ts rules. Returns human-readable violations (empty = clean). */
/** Exact expressions exempt from SECRET_TERMS: the URL check that REJECTS embedded credentials. */
export const CONFIG_EXEMPT_EXPRESSIONS = ["u.username || u.password"];

export function scanConfigSource(src: string): string[] {
  let code = stripComments(src);
  for (const e of CONFIG_EXEMPT_EXPRESSIONS) code = code.split(e).join("");
  const v: string[] = [];
  for (const m of code.matchAll(SECRET_TERMS)) v.push(`secret term: ${m[0]}`);
  for (const m of code.matchAll(KEYSTORE_TOKEN))
    if (!CONFIG_KEYSTORE_ALLOW.has(m[0])) v.push(`keystore/unlock reference not allow-listed: ${m[0]}`);
  for (const n of envNames(code)) {
    if (SECRET_ENV_NAME.test(n)) v.push(`secret-like env var: ${n}`);
    else if (!CONFIG_ENV.has(n)) v.push(`env var not allow-listed: ${n}`);
  }
  if (/\benv\s*\[\s*[^"'`\s]/.test(code)) v.push("dynamic env access");
  if (/process\.env\s*\[/.test(code)) v.push("dynamic process.env access");
  // The only legitimate use is loadConfig's default argument `= process.env)`; reads go through the
  // `env` parameter, which the allow-list above checks. Destructuring or member access on process.env is refused.
  v.push(...computedEnvAccess(code, /^\.env\s*\)/));
  return v;
}

/** Sensitive tokens in the live wiring files: counted exactly, so any new reference fails review. */
const WIRING_TOKEN =
  /[A-Za-z0-9_]*(?:keystore|unlock|passphrase|mnemonic|seed|private|signMessage|secret|passw|rawKey|raw_key)[A-Za-z0-9_]*/gi;
/** Never allowed in wiring files, whatever the count. */
const WIRING_FORBIDDEN =
  /mnemonic|\bseeds?\b|decryptSeed|ed25519KeyFromSeed|private[\s_-]?key|secret[\s_-]?key|signing[\s_-]?key|raw[\s_-]?key|key[\s_-]?material|password|passwd|\bpwd\b|signMessage|process\.env|\benv\b/gi;

/** process members the wiring files may use (exit, signal handlers, pid, uid). Anything else (process.env,
 *  process["env"], destructuring, aliasing) is indirect environment access. */
const WIRING_PROCESS_OK = /^\.(?:exit|on|pid|getuid)\b/;

/** Every `process` occurrence must be followed by an allowed member; bracket/Reflect/globalThis access is refused. */
export function computedEnvAccess(code: string, allowedMember: RegExp): string[] {
  const v: string[] = [];
  for (const m of code.matchAll(/\bprocess\b/g)) {
    const rest = code.slice((m.index ?? 0) + m[0].length).replace(/^\s+/, "");
    if (!allowedMember.test(rest)) v.push(`indirect process access: process${rest.slice(0, 12)}`);
  }
  if (/\[\s*["'`]env["'`]\s*\]/.test(code)) v.push('computed env access: ["env"]');
  if (/\bReflect\s*\.\s*get\b|\bglobalThis\b|\bObject\s*\.\s*(?:entries|keys|values|assign)\s*\(\s*process/.test(code))
    v.push("reflective global access");
  return v;
}

export function sensitiveTokens(src: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of stripComments(src).matchAll(WIRING_TOKEN)) out[m[0]] = (out[m[0]] ?? 0) + 1;
  return out;
}

/** Wiring rules: exact token multiset + forbidden terms. */
export function scanWiringSource(src: string, expected: Record<string, number>): string[] {
  const code = stripComments(src);
  const v: string[] = [];
  for (const m of code.matchAll(WIRING_FORBIDDEN)) v.push(`forbidden in wiring: ${m[0]}`);
  v.push(...computedEnvAccess(code, WIRING_PROCESS_OK));
  const got = sensitiveTokens(src);
  for (const k of new Set([...Object.keys(got), ...Object.keys(expected)]))
    if ((got[k] ?? 0) !== (expected[k] ?? 0)) v.push(`sensitive reference ${k}: expected ${expected[k] ?? 0}, found ${got[k] ?? 0}`);
  return v;
}

/** Files (relative to apps/rental-mcp/src) that construct the keystore signing backend. */
export const constructsSigningBackend = (src: string) => /new\s+KeystoreSigningBackend\s*\(/.test(stripComments(src));
