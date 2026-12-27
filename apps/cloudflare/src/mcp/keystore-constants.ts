// Network identifiers for the payg-mcp bundle (Task 015 CF-4, design §3.6 condition 1). The unchanged
// `payments/provider-submitter.ts` imports `TESTNET_CAIP2` from `payments/keystore.ts`, which also
// holds the keystore file format, scrypt and unlock helpers. In the payg-mcp bundle only, esbuild
// resolves `payments/keystore.ts` to this module (build.ts), so no keystore code is bundled. The
// values are the network identifiers only (public constants); a Node test checks that they equal the
// real module's exports. Anything else imported from keystore.ts fails the build (no silent stub).
export const TESTNET_GENESIS_HASH_B64 = "SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=";
export const TESTNET_GENESIS_ID = "testnet-v1.0";
export const TESTNET_CAIP2 = "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe";
export const MAINNET_GENESIS_HASH_B64 = "wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=";
