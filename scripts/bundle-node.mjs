import { readFileSync, rmSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";

/**
 * The esbuild options for a program run from its bundle, `<dir>/dist/*.mjs`.
 * Empties `dist` first.
 *
 * Workspace packages (`@ucch/*`) are sources, so they are compiled in; every
 * npm package stays an import. Only `manifest`'s dependencies are installed
 * beside the bundle, so one it leaves out fails the build here. It would
 * otherwise crash the program on start, while a development checkout, where
 * every package is installed, still finds it.
 */
export function nodeBundle(dir, manifest, entries) {
  const outdir = join(dir, "dist");
  rmSync(outdir, { recursive: true, force: true });
  const installed = JSON.parse(readFileSync(join(dir, manifest), "utf8")).dependencies;
  return {
    entryPoints: Object.fromEntries(Object.entries(entries).map(([name, file]) => [name, join(dir, file)])),
    outdir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    sourcemap: "linked",
    // Stack traces need only the positions. Node keeps the whole map in memory
    // once it has printed one: 40 MB less for the server without the sources.
    sourcesContent: false,
    logLevel: "info",
    // The workspace's own TypeScript imports its siblings with `.js` specifiers.
    resolveExtensions: [".ts", ".tsx", ".js", ".mjs", ".json"],
    plugins: [{
      name: "external-npm",
      setup(b) {
        b.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith("@ucch/") || args.path.startsWith("node:")) return undefined;
          const name = args.path.split("/", args.path.startsWith("@") ? 2 : 1).join("/");
          if (!(name in installed) && !isBuiltin(args.path)) {
            return { errors: [{ text: `"${name}" is not in ${join(dir, manifest)} dependencies, so the packaged program cannot load it` }] };
          }
          return { path: args.path, external: true };
        });
      },
    }],
    // For the odd CommonJS module an ESM bundle still has to `require`.
    banner: {
      js: "import { createRequire as __ucchCreateRequire } from 'node:module'; const require = __ucchCreateRequire(import.meta.url);",
    },
  };
}
