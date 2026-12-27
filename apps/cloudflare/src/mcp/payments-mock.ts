// MOCK-only view of the payment core for the payg-mcp bundle (Task 015 CF-4; design §2.2 scanner rule,
// §3.6 condition 1; CF-0 finding F-2). In the payg-mcp bundle only, esbuild resolves every import of
// `apps/rental-mcp/src/payments/index.ts` to this module (build.ts), so the unchanged modules that
// import the index (lifecycle.ts, read-tools.ts, mock-signing.ts, ...) get exactly the payment modules
// below and the bundle never contains keystore.ts, keystore-backend.ts, unlock.ts, live-evidence.ts or
// payments/live/*. The payment modules themselves are used as is (no file under payments/ changes).
export * from "../../../rental-mcp/src/payments/algorand.ts";
export * from "../../../rental-mcp/src/payments/coordinator.ts";
export * from "../../../rental-mcp/src/payments/evidence.ts";
export * from "../../../rental-mcp/src/payments/intent.ts";
export * from "../../../rental-mcp/src/payments/journal.ts";
export * from "../../../rental-mcp/src/payments/policy.ts";
export * from "../../../rental-mcp/src/payments/provider-submitter.ts";
export * from "../../../rental-mcp/src/payments/signer.ts";
export * from "../../../rental-mcp/src/payments/submitter.ts";
