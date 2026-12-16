export default {
  testRunner: "vitest",
  plugins: ["@stryker-mutator/vitest-runner"],
  concurrency: 2,
  incremental: true,
  reporters: ["clear-text", "html", "json"],
  mutate: [
    "packages/agent/src/context.ts",
    "packages/agent/src/tools/format.ts",
    "apps/server/src/route-audit.ts",
    "apps/server/src/agent-outputs.ts",
  ],
};
