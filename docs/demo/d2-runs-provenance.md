# D2 demo runs — provenance

The three transcripts in this directory were regenerated for **Task 011.0** (Phase 0, trust & correctness) on branch `feat/phase0-trust` at code commit **`61c640a`** (PR #22 final-review remediation) on 2026-12-21, with `DEMO_RUN=<n> npm run demo:e2e`. Each run used its own fresh `TMPDIR`; no processes or run directories were left afterwards. The commit that adds these files changes only `docs/` relative to `61c640a`.

| File | SHA-256 | Gates |
|---|---|---|
| `d2-run-1.json` | `7a4ba300ff793401932598fbc79c4ab85f39339ecfbb454672a1b884f5f607e4` | all PASS |
| `d2-run-2.json` | `de76945c254f605c9f0a77e21cec3404007c634e73f7082e725661f9738b8a81` | all PASS |
| `d2-run-3.json` | `2c03980c2e5fa313a7f7c02006d83bb7676e1bbf5266f8dba0dbda03a6bccb83` | all PASS |

Gates checked in every run: D2-A topology, D2-A outbound blocked/recorded, D2-B happy path, D2-C drill A (relay), D2-C drill A-direct, D2-C drill B (MCP SIGKILL after signing), D2-C drill C (component unavailable), and D2-D no secrets in the transcript. `apps/e2e/test/d2-artifacts.test.ts` passes on these files: the secret scan, and (Task 011.0) the MOCK-evidence check — `"mode": "MOCK"` on the transcript and on every recorded tool result, `get_rental` evidence `evidenceSource: "mock"`, and no explorer URL or link or `evidenceSource: "chain"` anywhere.

The transcripts do not record the commit themselves. This file is the binding: to verify, check out `61c640a`, compare the hashes, and re-run `npm run demo:e2e`.

Superseded: the first 011.0 set at `7ed355e` (`355982b9…587f`, `6abbb811…3c30`, `3ee68f0e…bfd6b`). Previous set (Task 010.2, `main` `465fb08`): `595a4aac…f8f0`, `b5c891a9…46d0`, `df008497…8162`. Those runs predate the mode marker and are superseded.

Mock only: no TestNet or MainNet, no real signing, no keys.
