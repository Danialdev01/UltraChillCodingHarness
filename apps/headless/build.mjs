#!/usr/bin/env node
/**
 * Bundles the headless node into `dist/headless.mjs` (plan10 B1), the way
 * apps/server/build.mjs bundles the server: the `@ucch/*` TypeScript sources
 * are compiled in, npm packages stay imports (node-pty is native). A node
 * installs runtime-package.json's packages beside it.
 */
import { build } from "esbuild";
import { nodeBundle } from "../../scripts/bundle-node.mjs";

await build(nodeBundle(import.meta.dirname, "runtime-package.json", { headless: "src/main.ts" }));
