# D2 demo runs — provenance

The three transcripts in this directory were regenerated on **`main` `465fb08`** (the PR #19 merge commit) on 2026-12-21, with `npm run demo:e2e`. Each run started from a clean state with its own temporary directory. No processes or run directories were left afterwards.

The code is unchanged from the reviewed PR head: `git diff d549804 465fb08 -- . ':!docs' ':!logs'` is empty.

| File | SHA-256 | Gates |
|---|---|---|
| `d2-run-1.json` | `595a4aac39ed034b7115998b2db664e99c991ba4049d0f7363741cc8c154f8f0` | all PASS |
| `d2-run-2.json` | `b5c891a9b5c104ea8eb86301a53f800b59ed224d8ff531461091e2b4618846d0` | all PASS |
| `d2-run-3.json` | `df008497781e442c549456276c2cd6295614baf891969d57fd661b99ad918162` | all PASS |

Gates checked in every run: D2-A topology, D2-A outbound blocked/recorded, D2-B happy path, D2-C drill A (relay), D2-C drill A-direct, D2-C drill B (MCP SIGKILL after signing), D2-C drill C (component unavailable), and D2-D no secrets in the transcript. `apps/e2e/test/d2-artifacts.test.ts` (secret scan) passes on these files.

The transcripts do not record the commit themselves. This file is the binding: to verify, check out `465fb08`, compare the hashes, and re-run `npm run demo:e2e`.

Mock only: no TestNet or MainNet, no real signing, no keys.
