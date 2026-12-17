import { ALGORAND_TESTNET, type Resource, USDC_TESTNET_ASA } from "@payg/rental-domain";

/** The MVP catalogue: one simulated exclusive test instrument (demo storyboard). */
export function defaultCatalog(payTo: string): Resource[] {
  return [
    {
      resourceId: "dev-scope-01",
      type: "test-equipment",
      title: "Bench Oscilloscope (simulated)",
      exclusive: true,
      available: true,
      pricing: [{ durationSec: 300, amount: "50000" }], // 0.05 USDC per 5 min
      asset: { network: ALGORAND_TESTNET, asaId: USDC_TESTNET_ASA, decimals: 6 },
      payTo,
      holdSec: 90,
      refundPolicy: "none",
      operations: ["measure", "self_test"],
    },
  ];
}
