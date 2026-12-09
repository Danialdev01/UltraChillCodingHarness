import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/** The file and git suites again, every temp path served by a node over the link (plan10 B4). */
export default defineConfig({
  // The executor suite runs against the routed executor (plan10 C4).
  resolve: { alias: [{ find: /^\.\/host\.js$/, replacement: fileURLToPath(new URL("./tests/nodes/routed-host-shim.ts", import.meta.url)) }] },
  test: {
    include: [
      "apps/server/src/files.test.ts",
      "apps/server/src/clone.test.ts",
      "apps/server/src/git.test.ts",
      "apps/server/src/project-files.test.ts",
      "apps/server/src/project-git.test.ts",
      "packages/agent/src/executors/host.test.ts",
    ],
    setupFiles: ["tests/nodes/remote-setup.ts"],
    environment: "node",
    maxWorkers: "50%",
  },
});
