// Task 015 CF-4 units (Node): the pieces of the hosted MCP that do not need workerd.
// - the persistent sealed MOCK key (design §3.4, §3.6 condition 2): seal/open, AAD binding, tamper,
//   load-or-generate, refusal to replace a lost key, redactor registration;
// - the bundle-time substitutes keep the interfaces of the modules they replace (keystore constants,
//   MOCK payment index, DO-backed ProtectedJsonFile);
// - scopes, profiles and capabilities (D-7(a)); the sealing secret (condition 2(a));
// - the local wrangler files for payg-mcp and the stub IdP match their renderer, with no account, route
//   or secret value.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { Redactor } from "../../rental-mcp/src/log.ts";
import * as realPayments from "../../rental-mcp/src/payments/index.ts";
import * as realKeystore from "../../rental-mcp/src/payments/keystore.ts";
import * as realProtected from "../../rental-mcp/src/protected-file.ts";
import {
  MockKeyError,
  mockAddressOfSeed,
  openSeed,
  PersistentMockSigningBackend,
  type SealedKeySlot,
  sealSeed,
} from "../../rental-mcp/src/runtime/persistent-mock-signing.ts";
import { tenantOf } from "../src/identity.ts";
import * as doProtected from "../src/mcp/do-protected-file.ts";
import * as keystoreConstants from "../src/mcp/keystore-constants.ts";
import { MCP_WRANGLER_DIR, MCP_WRANGLER_NAMES, mcpWranglerFile, renderMcpWranglerToml } from "../src/mcp/mcp-wrangler.ts";
import * as mockPayments from "../src/mcp/payments-mock.ts";
import {
  capabilityFor,
  grantScopes,
  parseRenterName,
  profileFor,
  RenterRefusedError,
  renterName,
  renterSealKey,
  requireRenterSealSecret,
} from "../src/mcp/renter-identity.ts";

const T = tenantOf("https://stub-idp.payg.test/", "alice");
const slot = (): SealedKeySlot & { v: string | null } => {
  const s = {
    v: null as string | null,
    read: () => s.v,
    write: (x: string) => {
      s.v = x;
    },
  };
  return s;
};

describe("Task 015 CF-4: persistent sealed MOCK key", () => {
  const key = randomBytes(32);
  test("seal/open round trip; another key, other additional data or a flipped bit does not open", () => {
    const seed = randomBytes(32);
    const sealed = sealSeed(key, "renter:a", seed);
    assert.match(sealed, /^enc:v1:/);
    assert.ok(!sealed.includes(seed.toString("base64url")));
    assert.deepEqual(openSeed(key, "renter:a", sealed), seed);
    assert.throws(() => openSeed(randomBytes(32), "renter:a", sealed), MockKeyError);
    assert.throws(() => openSeed(key, "renter:b", sealed), MockKeyError);
    const raw = Buffer.from(sealed.slice(7), "base64url");
    raw[raw.length - 1] ^= 1;
    assert.throws(() => openSeed(key, "renter:a", `enc:v1:${raw.toString("base64url")}`), MockKeyError);
    assert.throws(() => sealSeed(Buffer.alloc(16), "x", seed), MockKeyError);
  });

  test("first use generates and seals; the next instance loads the same key (address stable); seed registered with the redactor", async () => {
    const s = slot();
    const r1 = new Redactor();
    const b1 = new PersistentMockSigningBackend({ slot: s, sealKey: key, aad: "renter:a", redactor: r1 });
    assert.equal(b1.generated, true);
    assert.ok(s.v);
    const seed = openSeed(key, "renter:a", s.v!);
    assert.equal(mockAddressOfSeed(seed), b1.address);
    assert.equal(r1.redact(`x ${seed.toString("hex")} y`), "x [redacted] y");
    assert.equal(r1.redact(seed.toString("base64url")), "[redacted]");
    const b2 = new PersistentMockSigningBackend({ slot: s, sealKey: key, aad: "renter:a", redactor: new Redactor() });
    assert.equal(b2.generated, false);
    assert.equal(b2.address, b1.address);
    assert.throws(
      () => new PersistentMockSigningBackend({ slot: s, sealKey: randomBytes(32), aad: "renter:a", redactor: new Redactor() }),
      /does not open/,
    );
  });

  test("a lost key is never replaced while records remain (beforeGenerate refuses; nothing is written)", () => {
    const s = slot();
    assert.throws(
      () =>
        new PersistentMockSigningBackend({
          slot: s,
          sealKey: key,
          aad: "renter:a",
          redactor: new Redactor(),
          beforeGenerate: () => {
            throw new MockKeyError("MOCK_KEY_LOST", "records remain");
          },
        }),
      /records remain/,
    );
    assert.equal(s.v, null);
  });
});

describe("Task 015 CF-4: bundle-time substitutes keep the replaced interfaces", () => {
  test("keystore-constants: the public network identifiers equal the real keystore.ts exports", () => {
    for (const [k, v] of Object.entries(keystoreConstants)) assert.equal((realKeystore as Record<string, unknown>)[k], v, k);
  });

  test("payments-mock: a subset of payments/index.ts without keystore, unlock or live-evidence exports", () => {
    const mock = new Set(Object.keys(mockPayments));
    for (const k of mock) assert.ok(k in realPayments, `${k} is not a payments/index.ts export`);
    for (const k of ["unlockKeystore", "KeystoreSigningBackend", "decryptSeed", "encryptSeed", "readKeystoreFile"])
      assert.ok(!mock.has(k) && k in realPayments, k);
    for (const k of [
      "PaymentCoordinator",
      "GuardedSigner",
      "PaymentJournal",
      "FilePolicySource",
      "X402ProviderSubmitter",
      "PaymentAuthority",
    ])
      assert.ok(mock.has(k), k);
  });

  test("do-protected-file: the same exports as protected-file.ts", () => {
    const want = Object.keys(realProtected).sort();
    const have = Object.keys(doProtected).filter((k) => !["registerDoHome", "unregisterDoHome", "PROTECTED_FILES_DDL"].includes(k));
    assert.deepEqual(have.sort(), want);
  });
});

describe("Task 015 CF-4: scopes, profiles and the sealing secret", () => {
  test("grant scopes: only supported ones, reserve implies read; the profile is recorded from them", () => {
    assert.deepEqual(grantScopes(["rentals:reserve"]), ["rentals:read", "rentals:reserve"]);
    assert.deepEqual(grantScopes(["rentals:read", "payments:live", "admin"]), ["rentals:read"]);
    assert.deepEqual(grantScopes([]), []);
    assert.equal(profileFor(["rentals:read", "rentals:reserve"]), "demo");
    assert.equal(profileFor(["rentals:read"]), "readonly");
  });

  test("capability per call: token scopes capped by the profile", () => {
    assert.equal(capabilityFor("demo", ["rentals:read", "rentals:reserve"]), "reserve");
    assert.equal(capabilityFor("demo", ["rentals:read"]), "readonly");
    assert.equal(capabilityFor("readonly", ["rentals:read", "rentals:reserve"]), "readonly");
    assert.equal(capabilityFor("demo", []), null);
    assert.equal(capabilityFor("demo", ["dashboard:read"]), null);
  });

  test("renter names: <tenant>/<profile> only", () => {
    assert.equal(renterName(T, "demo"), `${T}/demo`);
    assert.deepEqual(parseRenterName(`${T}/readonly`), { tenant: T, profile: "readonly" });
    for (const bad of [`${T}/admin`, "x/demo", `${T}/demo/x`, `${T}`]) assert.equal(parseRenterName(bad), null, bad);
    assert.throws(() => renterName("nope", "demo"));
  });

  test("RENTER_SEAL_SECRET: missing or short is refused; the derived key differs per renter", () => {
    for (const v of [undefined, "", "short", 42]) assert.throws(() => requireRenterSealSecret(v), RenterRefusedError);
    const secret = randomBytes(32).toString("base64url");
    const a = renterSealKey(secret, `${T}/demo`);
    assert.equal(a.length, 32);
    assert.notDeepEqual(a, renterSealKey(secret, `${T}/readonly`));
    assert.notDeepEqual(a, renterSealKey(randomBytes(32).toString("base64url"), `${T}/demo`));
    assert.throws(() => renterSealKey(secret, "not-a-renter"));
  });
});

describe("Task 015 CF-4: wrangler files for payg-mcp and the local stub IdP", () => {
  test("one file per MCP script in wrangler/mcp/, nothing else", () => {
    assert.deepEqual(
      readdirSync(MCP_WRANGLER_DIR)
        .filter((f) => f.endsWith(".toml"))
        .sort(),
      MCP_WRANGLER_NAMES.map((n) => `${n}.toml`).sort(),
    );
  });
  for (const name of MCP_WRANGLER_NAMES) {
    test(`${name}.toml is the rendered layout; no account, route, public URL or secret value`, () => {
      assert.ok(existsSync(mcpWranglerFile(name)));
      const text = readFileSync(mcpWranglerFile(name), "utf8");
      assert.equal(text, renderMcpWranglerToml(name), "regenerate with: node --import tsx apps/cloudflare/src/generate.ts --write");
      const body = text
        .split("\n")
        .filter((l) => !l.startsWith("#"))
        .join("\n");
      assert.ok(!/^\s*(account_id|route|routes|custom_domain|zone_id|zone_name)\s*=/m.test(body));
      assert.ok(/^workers_dev = false$/m.test(body) && /^preview_urls = false$/m.test(body));
      assert.ok(!/^\[vars\]/m.test(body), "no var values in the file");
      assert.ok(!/RENTER_SEAL_SECRET\s*=|STUB_IDP_SECRET\s*=/.test(body));
      assert.ok(!/remote\s*=\s*true/.test(body), "no remote bindings");
      assert.ok(!/\[\[(d1_databases|r2_buckets)\]\]/.test(body));
    });
  }
});
