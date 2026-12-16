#!/usr/bin/env node
/**
 * Bundles the bridge into one file, `dist/omp-bridge.mjs` (solution §10.1).
 *
 * Unlike the server's bundle, everything goes in, the MCP SDK included: the
 * CLI starts the bridge as `node <file>` from wherever the image puts it, with
 * no node_modules beside it to resolve from.
 */
import { build } from "esbuild";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "dist");

rmSync(out, { recursive: true, force: true });

await build({
  entryPoints: { "omp-bridge": join(here, "src/index.ts") },
  outdir: out,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: "linked",
  logLevel: "info",
  // The workspace's own TypeScript imports its siblings with `.js` specifiers.
  resolveExtensions: [".ts", ".tsx", ".js", ".mjs", ".json"],
  // For the odd CommonJS module an ESM bundle still has to `require`.
  banner: {
    js: "import { createRequire as __ucchCreateRequire } from 'node:module'; const require = __ucchCreateRequire(import.meta.url);",
  },
});

await build({
  entryPoints: {
    "ucch-capture": join(here, "src/capture-cli.ts"),
    "ucch-capture-hook": join(here, "src/capture-hook.ts"),
    "done-hook": join(here, "src/done-hook.ts"),
  },
  outdir: out,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  banner: { js: "#!/usr/bin/env node" },
});
chmodSync(join(out, "ucch-capture.mjs"), 0o755);

// Only this directory is added to the CLI's PATH.
const bin = join(out, "bin");
mkdirSync(bin, { recursive: true });
writeFileSync(join(bin, "ucch-capture"), `#!/bin/sh
exec node "$(dirname "$0")/../ucch-capture.mjs" "$@"
`, { mode: 0o755 });
