import { join } from "node:path";

/**
 * Where UCCH Native keeps everything, under Electron's `userData`
 * (named after the package: `~/.config/@ucch/desktop` on Linux, and the same
 * under `%APPDATA%` on Windows; `scripts/arch.sh` removes it on request):
 *
 *   versions/<sha>/          an unpacked app layer (the newest 3 are kept)
 *     layer.json             {sha, version, migrations, entries}
 *     server/                the server: dist/server.mjs, node_modules, migrations/, doc-kit/
 *     web/                   Next standalone: apps/web/server.js, .next/static, public
 *     headless/              the headless bundle: dist/headless.mjs, node_modules
 *   versions/.tmp-*          an unpack in progress (removed at start)
 *   downloads/               tarballs being downloaded (removed once unpacked)
 *   state/app-layer.json     current sha, history, bad shas
 *   db/                      PGlite's data folder (DATABASE_URL=file:...)
 *   db-backups/<sha>/        a copy of db/ taken before switching to <sha>
 *   keys/                    the device key (safeStorage-encrypted, or 0600 plain)
 *   workspaces/, creds/      the runtime's project and login folders
 *   settings.json            shell settings (autostart)
 *
 * The shell also carries the layer it was built with in its resources
 * (`<resources>/app-layer/app-layer.tar.gz` and `app-layer.json`), installed
 * on first run so the app works before it has ever been online.
 */
export interface Layout {
  root: string;
  versions: string;
  downloads: string;
  state: string;
  db: string;
  dbBackups: string;
  keys: string;
  workspaces: string;
  creds: string;
  settings: string;
}

export function layoutFor(userData: string): Layout {
  return {
    root: userData,
    versions: join(userData, "versions"),
    downloads: join(userData, "downloads"),
    state: join(userData, "state", "app-layer.json"),
    db: join(userData, "db"),
    dbBackups: join(userData, "db-backups"),
    keys: join(userData, "keys"),
    workspaces: join(userData, "workspaces"),
    creds: join(userData, "creds"),
    settings: join(userData, "settings.json"),
  };
}

/** `layer.json` at the root of every app-layer tarball. */
export interface LayerInfo {
  sha: string;
  version: string;
  migrations: number;
  /** Entry files, relative to the version folder. */
  entries: { server: string; web: string; headless: string };
}

export const LAYER_FILE = "layer.json";

export const DEFAULT_ENTRIES: LayerInfo["entries"] = {
  server: "server/dist/server.mjs",
  web: "web/apps/web/server.js",
  headless: "headless/dist/headless.mjs",
};

export function parseLayerInfo(value: unknown): LayerInfo {
  const v = value as Partial<LayerInfo> | null;
  if (!v || typeof v.sha !== "string" || typeof v.version !== "string") throw new Error("layer.json: sha and version are required");
  const entries = { ...DEFAULT_ENTRIES, ...(v.entries ?? {}) };
  for (const path of Object.values(entries)) {
    if (typeof path !== "string" || path.startsWith("/") || path.split(/[\\/]/).includes("..")) throw new Error("layer.json: bad entry path");
  }
  return { sha: v.sha, version: v.version, migrations: typeof v.migrations === "number" ? v.migrations : -1, entries };
}
