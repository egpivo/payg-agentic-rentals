# Gate E1-pre: facilitator read-only verification (2026-12-25)

This is step 0.2 of [testnet-live-procedure.md](../../testnet-live-procedure.md). The step makes one read-only request and nothing else. No wallet or keystore was created or opened, and nothing was signed, funded, opted in or paid. No algod, indexer or MainNet endpoint was contacted. **Gate E1 remains unauthorized.**

## Request

| Field | Value |
|---|---|
| Endpoint | `GET https://facilitator.goplausible.xyz/supported` |
| Request | No body, no credentials, no wallet. Generic client name. |
| Timestamp (UTC) | 2026-12-25T12:24:56Z (sent). Server `date` header: Fri, 25 Dec 2026 12:24:57 GMT |
| HTTP status | 200 (HTTP/2) |
| Content type | `application/json` |
| Content length | 1370 bytes |
| Raw response | [`supported-2026-12-25T122456Z.json`](supported-2026-12-25T122456Z.json): the exact bytes received, unmodified, with no trailing newline |
| SHA-256 of raw response | `f00f0e6e2cb0c6dfa45e2d1f6e3ceaac7c4fea70a46462125a0f68a77e8d9d8e` |

The other response headers (Cloudflare `cf-ray`, `report-to`, `nel` and security headers) are not recorded here. They carry per-request identifiers and are not evidence of the facilitator's capabilities.

To check the stored file:

```
shasum -a 256 docs/operations/evidence/e1-pre/supported-2026-12-25T122456Z.json
```

## Relevant entries

The response lists 8 `kinds`, all `x402Version: 2` with `scheme: "exact"`. Two of them are Algorand TestNet:

| `network` | `extra.feePayer` |
|---|---|
| `algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe` (the identifier PAYG uses, `ALGORAND_TESTNET`) | `ZMFK2OI7ZBD2U27ISERZC4S6LKM6WMFJPZQ4MYNJDZ2VNBNMBA67RA22AA` |
| `algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=` (the full genesis hash) | `ZMFK2OI7ZBD2U27ISERZC4S6LKM6WMFJPZQ4MYNJDZ2VNBNMBA67RA22AA` |

`signers["algorand:*"]` is that same address. It is also the fee payer recorded in Phase 0 on 2026-12-17. The other entries are Algorand MainNet, Base, Base Sepolia and Solana; PAYG does not use them and refuses MainNet.

## Findings

| Capability | Status | Basis |
|---|---|---|
| Algorand TestNet network support | **Verified** | `exact` is listed on `algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe`. |
| x402 v2 `exact` scheme | **Verified** | `x402Version: 2`, `scheme: "exact"`. This matches the provider's `ExactAvmScheme` registration and its `x402Version === 2` check. |
| Fee payer (sponsored fees) | **Advertised; actual payment unverified** | `extra.feePayer` is present. Whether the facilitator actually pays the fees is its policy, and is shown only by a real payment (procedure step 6). |
| USDC ASA 10458941 support | **Unverified** | `/supported` lists schemes and networks, not assets. The only USDC evidence remains the two Phase 0 transfers of 2026-12-17 ([phase0-results.md](../../../research/phase0-results.md)), which were not rentals. |

**Verdict: PASS** against the procedure's condition: "lists `exact` on `algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe` with an `extra.feePayer`". No incompatibility with PAYG was found. This result does not authorize any later step.
