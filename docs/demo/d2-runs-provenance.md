# D2 demo runs — provenance

The three transcripts in this directory were regenerated for **Task 011.0** (Phase 0, trust & correctness) on branch `feat/phase0-trust` at code commit **`7ed355e`** on 2026-12-21, with `DEMO_RUN=<n> npm run demo:e2e`. Each run used its own fresh `TMPDIR`; no processes or run directories were left afterwards. The commit that adds these files changes only `docs/` relative to `7ed355e`.

| File | SHA-256 | Gates |
|---|---|---|
| `d2-run-1.json` | `355982b9c80023df247cf139106df4e2fdc872ef8f34fab6d030a83ae626587f` | all PASS |
| `d2-run-2.json` | `6abbb811b931ee8e6a718201153ed1ba253fa74648dd91311edc6d4486013c30` | all PASS |
| `d2-run-3.json` | `3ee68f0e0313ac24e2a91f2d458edb936b63e60cbede41d7c1b049a1a1dfbd6b` | all PASS |

Gates checked in every run: D2-A topology, D2-A outbound blocked/recorded, D2-B happy path, D2-C drill A (relay), D2-C drill A-direct, D2-C drill B (MCP SIGKILL after signing), D2-C drill C (component unavailable), and D2-D no secrets in the transcript. `apps/e2e/test/d2-artifacts.test.ts` passes on these files: the secret scan, and (Task 011.0) the MOCK-evidence check — `"mode": "MOCK"` on the transcript and on every recorded tool result, `get_rental` evidence `evidenceSource: "mock"`, and no explorer URL, `lora.algokit.io` link or `evidenceSource: "chain"` anywhere.

The transcripts do not record the commit themselves. This file is the binding: to verify, check out `7ed355e`, compare the hashes, and re-run `npm run demo:e2e`.

Previous set (Task 010.2, `main` `465fb08`): `595a4aac…f8f0`, `b5c891a9…46d0`, `df008497…8162`. Those runs predate the mode marker and are superseded.

Mock only: no TestNet or MainNet, no real signing, no keys.
