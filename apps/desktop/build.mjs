#!/usr/bin/env node
/**
 * Bundles UCCH Native's main process and preload into `dist/` as CommonJS
 * (Electron's main entry), with the build-time constants main.ts reads:
 *
 *   UCCH_DEFAULT_MAIN           optional: pre-fills the server a fresh install asks for
 *   UCCH_RELEASE_REPO           owner/name of the GitHub repository with the releases
 *   DESKTOP_RELEASE_PUBLIC_KEY  base64 raw Ed25519 key the manifests are signed with
 *
 * Without a public key the app has no release updates; on Arch it rebuilds itself
 * instead (src/update/source.ts).
 */
import { build } from "esbuild";

const define = {
  __UCCH_DEFAULT_MAIN__: JSON.stringify(process.env.UCCH_DEFAULT_MAIN ?? ""),
  __UCCH_RELEASE_REPO__: JSON.stringify(process.env.UCCH_RELEASE_REPO ?? "Danialdev01/UltraChillCodingHarness"),
  __UCCH_RELEASE_PUBLIC_KEY__: JSON.stringify(process.env.DESKTOP_RELEASE_PUBLIC_KEY ?? ""),
  __UCCH_PROTOCOL__: "1",
};

const common = {
  absWorkingDir: import.meta.dirname,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  sourcemap: true,
  external: ["electron", "electron-updater"],
  define,
  logLevel: "info",
};

await build({ ...common, entryPoints: { main: "src/main.ts" }, outExtension: { ".js": ".cjs" }, outdir: "dist" });
await build({ ...common, entryPoints: { preload: "src/preload.ts", "account-preload": "src/account-preload.ts", "connect-preload": "src/connect-preload.ts" }, outExtension: { ".js": ".cjs" }, outdir: "dist" });
