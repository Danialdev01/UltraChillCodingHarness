#!/usr/bin/env node
/**
 * Bundles the server into `dist/server.mjs` -- and the collab service into
 * `dist/collab.mjs` -- for production.
 *
 * The workspace packages (`@ucch/*`) are TypeScript sources, so they are
 * compiled in. Everything from npm stays an ordinary `import` resolved from
 * node_modules at runtime: native modules (node-pty) cannot be bundled, and
 * the rest gain nothing from it but a fragile build.
 *
 * What the sources find beside themselves at runtime comes along: the shell
 * init files `terminals.ts` locates with `import.meta.url`, and the OMP guard
 * hook and the bridge's usage guide `@ucch/providers` does (`omp-assets.ts`). The migrations
 * and the document kit are found through MIGRATIONS_DIR and DOC_KIT_DIR.
 */
import { build } from "esbuild";
import { cpSync } from "node:fs";
import { join } from "node:path";
import { nodeBundle } from "../../scripts/bundle-node.mjs";

const here = import.meta.dirname;
const out = join(here, "dist");

await build(nodeBundle(here, "package.json", {
  // The API, and the collab service: its own process (deploy/s6/s6-rc.d/collab).
  server: "src/index.ts",
  collab: "src/collab.ts",
  // The Docker gateway sidecar (docker-compose.yml, `docker-gateway`).
  "docker-gateway": "src/docker-gateway-main.ts",
}));

cpSync(join(here, "../../packages/providers/assets/omp-hooks"), join(out, "omp-hooks"), {
  recursive: true,
  filter: (path) => !path.endsWith(".test.ts"),
});

cpSync(join(here, "../../packages/providers/assets/omp-bridge-guide.md"), join(out, "omp-bridge-guide.md"));

cpSync(join(here, "src/shell"), join(out, "shell"), {
  recursive: true,
  filter: (path) => !path.endsWith(".test.ts"),
});
cpSync(join(here, "src/starter-skills"), join(out, "starter-skills"), { recursive: true });
