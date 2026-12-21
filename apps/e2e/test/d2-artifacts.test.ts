// Task 010.2 (Gate D2): committed demo artifacts (docs/demo/) carry no secrets — no signed
// transaction bytes, access tokens, renterKeys, keys or introspection secrets. Hashes and txIds only.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { scanArtifact } from "../src/secret-scan.ts";
import { ROOT } from "../src/topology.ts";

const DIR = join(ROOT, "docs/demo");

/** Task 011.0: chain-evidence shapes that must never appear in a MOCK artifact. */
function mockEvidenceFindings(text: string): string[] {
  const out: string[] = [];
  if (/lora\.algokit\.io/i.test(text)) out.push("lora explorer link");
  if (/https?:\/\/[^\s"]*(explorer|allo\.info|algoexplorer|pera)[^\s"]*/i.test(text)) out.push("explorer URL");
  if (/"explorerUrl"\s*:\s*"/.test(text)) out.push("non-null explorerUrl");
  if (/"evidenceSource"\s*:\s*"chain"/.test(text)) out.push('evidenceSource "chain"');
  return out;
}

describe("D2 evidence artifacts: secret scan", () => {
  test("every file in docs/demo passes the scan", () => {
    const files = readdirSync(DIR).filter((f) => /\.(json|md)$/.test(f));
    assert.ok(files.filter((f) => /^d2-run-\d+\.json$/.test(f)).length >= 3, "three committed D2 runs");
    for (const f of files) assert.deepEqual(scanArtifact(readFileSync(join(DIR, f), "utf8")), [], f);
  });

  test("every committed run passed every gate", () => {
    for (const f of readdirSync(DIR).filter((x) => /^d2-run-\d+\.json$/.test(x))) {
      const d = JSON.parse(readFileSync(join(DIR, f), "utf8"));
      assert.ok(Object.keys(d.gates).length >= 7, f);
      for (const [g, v] of Object.entries(d.gates)) assert.equal(v, "PASS", `${f}: ${g}`);
    }
  });

  test("Task 011.0: MOCK artifacts never present chain evidence (no explorer link, no evidenceSource chain)", () => {
    const runs = readdirSync(DIR).filter((x) => /^d2-run-\d+\.json$/.test(x));
    assert.ok(runs.length >= 3);
    for (const f of readdirSync(DIR).filter((x) => /\.(json|md)$/.test(x))) {
      const text = readFileSync(join(DIR, f), "utf8");
      assert.deepEqual(mockEvidenceFindings(text), [], f);
    }
    for (const f of runs) {
      const d = JSON.parse(readFileSync(join(DIR, f), "utf8"));
      assert.equal(d.mode, "MOCK", `${f}: transcript mode marker`);
      const results = d.steps.filter((s: any) => String(s.step).startsWith("tool:")).map((s: any) => s.result);
      assert.ok(results.length > 10, f);
      for (const r of results) assert.equal(r.mode, "MOCK", `${f}: every recorded tool result carries the mode marker`);
      assert.ok(
        d.steps.some(
          (s: any) => s.step === "tool:get_rental" && s.result.ok && s.result.data.payments.every((p: any) => p.evidenceSource === "mock"),
        ),
        `${f}: get_rental shows mock evidence`,
      );
    }
    // the check itself detects what it guards against
    for (const bad of [
      `{"explorerUrl":"https://lora.algokit.io/testnet/transaction/X"}`,
      `{"evidenceSource":"chain"}`,
      `{"evidenceSource": "chain"}`,
      "see https://allo.info/tx/ABC",
      "https://testnet.explorer.perawallet.app/tx/ABC",
    ])
      assert.ok(mockEvidenceFindings(bad).length > 0, bad);
    assert.deepEqual(mockEvidenceFindings(`{"explorerUrl":null,"evidenceSource":"mock"}`), []);
  });

  test("the scan detects the shapes it guards against", () => {
    const b64 = Buffer.alloc(120, 7).toString("base64");
    for (const bad of [
      `{"accessToken":"tok_abcdefghijklmnop"}`,
      `{"renterKey":"rk_abcdefghijklmnop"}`,
      `{"signedTxnB64":"x"}`,
      `{"payment":"${b64}"}`,
      `{"s":"${"ab".repeat(24)}"}`,
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
      "-----BEGIN PRIVATE KEY-----",
    ])
      assert.ok(scanArtifact(bad).length > 0, bad);
    for (const ok of [
      `{"accessToken":"stored_locally"}`,
      `{"txId":"K7OVMDLOD6B73MSRLVVFNNT3367A2QMLWAX4SP6PA5OZH7OI7V7A"}`,
      `{"signedTxnSha256":"${"a1".repeat(32)}"}`,
      `{"paymentId":"act-${"0f".repeat(20)}"}`,
    ])
      assert.deepEqual(scanArtifact(ok), [], ok);
  });
});
