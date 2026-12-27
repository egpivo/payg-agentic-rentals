// Mock-mode identifiers shared by the Node runtime and the Workers mock facilitator (Task 015
// CF-2). Constants only: no imports, so a Workers bundle can use them without pulling in
// `payments/index.ts` (CF-0 finding F-2). Values unchanged from Task 010.1.

/** CAIP-2 id of Algorand TestNet: the identifier the mock provider stack pins. Nothing is sent to it. */
export const MOCK_NETWORK = "algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe";

/** TestNet genesis hash, used only as a fixed identifier in mock transactions (base64). */
export const MOCK_GENESIS_HASH_B64 = "SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=";
