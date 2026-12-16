export default {
  testRunner: "vitest",
  plugins: ["@stryker-mutator/vitest-runner"],
  concurrency: 2,
  incremental: true,
  // A failed or stopped run would otherwise leave a full copy of the checkout.
  cleanTempDir: "always",
  reporters: ["clear-text", "html", "json"],
  mutate: [
    "packages/agent/src/context.ts",
    "packages/agent/src/tools/format.ts",
    "apps/server/src/route-audit.ts",
    "apps/server/src/agent-outputs.ts",
  ],
};
