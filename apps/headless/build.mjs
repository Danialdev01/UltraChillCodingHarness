#!/usr/bin/env node
/**
 * Bundles the headless node into `dist/headless.mjs` (plan10 B1), the way
 * apps/server/build.mjs bundles the server: the `@ucch/*` TypeScript sources
 * are compiled in, npm packages stay imports (node-pty is native).
 */
import { build } from "esbuild";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "dist");
rmSync(out, { recursive: true, force: true });

await build({
  entryPoints: { headless: join(here, "src/main.ts") },
  outdir: out,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: "linked",
  logLevel: "info",
  resolveExtensions: [".ts", ".tsx", ".js", ".mjs", ".json"],
  plugins: [
    {
      // Workspace packages are sources: bundle them; every npm package stays an import.
      name: "external-npm",
      setup(b) {
        b.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith("@ucch/") || args.path.startsWith("node:")) return undefined;
          return { path: args.path, external: true };
        });
      },
    },
  ],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
