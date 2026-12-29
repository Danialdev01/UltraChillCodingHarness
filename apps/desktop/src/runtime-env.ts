import { createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { LayerInfo, Layout } from "./layout.js";

export async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? done(address.port) : fail(new Error("no port"))));
    });
  });
}

/** Shared by Electron and the packaged-layer smoke test. */
export function runtimeEnvironment(options: {
  dir: string;
  layout: Layout;
  layer: LayerInfo;
  shellVersion: string;
  serverPort: number;
  webPort: number;
  encryptionKey: string;
  secret: string;
}) {
  const { dir, layout, layer, shellVersion, serverPort, webPort, encryptionKey, secret } = options;
  const common = { NODE_ENV: "production", UCCH_NATIVE: "1", UCCH_APP_VERSION: layer.version, UCCH_SHELL_VERSION: shellVersion };

  // Server renders call the API, which answers only requests carrying the launch secret.
  const web = {
    ...common,
    PORT: String(webPort),
    HOSTNAME: "127.0.0.1",
    SERVER_ORIGIN: `http://127.0.0.1:${serverPort}`,
    UCCH_LOCAL_SECRET: secret,
  };
  const server = {
    ...common,
    PORT: String(serverPort),
    // The web build carries the same id; without it every page offers a "new version".
    BUILD_ID: layer.sha,
    HOST: "127.0.0.1",
    SECRET_KEY: encryptionKey,
    DATABASE_DRIVER: "pglite",
    DATABASE_URL: pathToFileURL(layout.db).toString(),
    MIGRATIONS_DIR: join(dir, "server", "migrations"),
    WORKSPACE_ROOT: layout.workspaces,
    // Which cloud project each synced folder is (native-sync.ts).
    UCCH_SYNC_LINKS: join(layout.root, "node", "state", "sync", "links"),
    CREDS_ROOT: layout.creds,
    CODE_INDEX_ROOT: join(layout.root, "code-index"),
    DOC_KIT_DIR: join(dir, "server", "doc-kit"),
    OMP_BRIDGE_BIN: join(dir, "server", "bridge", "omp-bridge.mjs"),
    AGENT_ALLOW_HOST_SHELL: "1",
    WEB_UPSTREAM: `http://127.0.0.1:${webPort}`,
    PUBLIC_WEB_ORIGIN: `http://127.0.0.1:${serverPort}`,
    UCCH_LOCAL_SECRET: secret,
  };
  return { web, server };
}
