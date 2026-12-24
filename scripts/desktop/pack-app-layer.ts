/**
 * Packs the app layer (plan14 §6, CI step 1): the deployed server, the web
 * standalone and the deployed headless, plus `layer.json`, into
 * `app-<sha>-<platform>.tar.gz`, and writes `app-layer.json` beside it for
 * the shell to bundle (layout.ts).
 *
 *   pnpm exec tsx scripts/desktop/pack-app-layer.ts \
 *     --sha <40 hex> --version 0.<run>.0 --platform linux-x64 \
 *     --server /out/server --web apps/web/.next/standalone --headless /out/headless \
 *     --out dist-desktop
 */
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { closePglite, migratePglite } from "../../packages/db/src/pglite.js";
import { DEFAULT_ENTRIES } from "../../apps/desktop/src/layout.js";
import { packTarGz } from "../../apps/desktop/src/update/tar.js";

const { values } = parseArgs({
  options: {
    sha: { type: "string" },
    version: { type: "string" },
    platform: { type: "string" },
    server: { type: "string" },
    web: { type: "string" },
    headless: { type: "string" },
    out: { type: "string", default: "dist-desktop" },
  },
});

for (const key of ["sha", "version", "platform", "server", "web", "headless"] as const) {
  if (!values[key]) throw new Error(`--${key} is required`);
}
const sha = values.sha!;
if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("--sha must be a full commit sha");
if (!/^\d+\.\d+\.\d+$/.test(values.version!)) throw new Error("--version must be x.y.z");

const migrations = (await readdir(join(values.server!, "migrations"))).filter((f) => /^\d{4}_.*\.sql$/.test(f)).length;
const stage = await mkdtemp(join(tmpdir(), "ucch-layer-"));
try {
  for (const service of ["server", "headless"] as const) {
    const source = resolve(values[service]!);
    // pnpm deploy --legacy leaves a hoisted self-link back to the build
    // checkout. The entry point is already bundled at the service root.
    const self = join(source, "node_modules", ".pnpm", "node_modules", "@ucch", service);
    await cp(source, join(stage, service), {
      recursive: true,
      verbatimSymlinks: true,
      filter: (path) => path !== self,
    });
  }
  await cp(resolve(values.web!), join(stage, "web"), { recursive: true, verbatimSymlinks: true });
  // Next's standalone output leaves the static files and public/ to the deployer.
  const webApp = join(values.web!, "..", "..");
  await cp(join(webApp, ".next", "static"), join(stage, "web", "apps", "web", ".next", "static"), { recursive: true });
  await cp(join(webApp, "public"), join(stage, "web", "apps", "web", "public"), { recursive: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  for (const entry of Object.values(DEFAULT_ENTRIES)) {
    if (!(await stat(join(stage, entry))).isFile()) throw new Error(`Missing runtime entry: ${entry}`);
  }
  if (!(await stat(join(stage, "server", "bridge", "omp-bridge.mjs"))).isFile()) throw new Error("Missing the agent tools bridge");
  // Only use a new staging directory. Never read the build host database.
  const template = join(stage, "db-template");
  try {
    await migratePglite(template, join(stage, "server", "migrations"));
  } finally {
    await closePglite(template);
  }
  await writeFile(join(stage, "layer.json"), JSON.stringify({ sha, version: values.version, migrations }, null, 2));

  await mkdir(values.out!, { recursive: true });
  const name = `app-${sha}-${values.platform}.tar.gz`;
  const file = join(values.out!, name);
  await packTarGz(stage, file);
  const bytes = await readFile(file);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const asset = { name, sha256, size: (await stat(file)).size, platform: values.platform };
  await writeFile(join(values.out!, `${name}.json`), JSON.stringify(asset, null, 2));
  await writeFile(join(values.out!, "app-layer.json"), JSON.stringify({ sha, version: values.version, sha256 }, null, 2));
  console.log(`${name}: ${asset.size} bytes, ${migrations} migrations, sha256 ${sha256}`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
