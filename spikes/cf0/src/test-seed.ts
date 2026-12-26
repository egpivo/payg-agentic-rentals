// CF-0 spike only: workerd forbids random values at module scope, and the test fixtures derive
// their MOCK payer at import time (payment-fixtures.ts: PAYER = testAddressOf(ephemeralTestSeed())).
// ephemeralTestSeed() reads this env var first, so set a fixed, public, never-funded MOCK test seed
// before the fixtures load. This is NOT a key for any real account.
import { createHash } from "node:crypto";

const proc = (globalThis as any).process;
proc.env.PAYG_TEST_EPHEMERAL_ED25519_SEED = createHash("sha256").update("payg-cf0-spike-public-mock-seed").digest("hex");
