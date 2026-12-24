/** Linux, Node 22. Pass an unpacked app layer. Excludes Electron and signed-in headless. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { layoutFor, parseLayerInfo } from "../../apps/desktop/src/layout.js";
import { prepareDatabase } from "../../apps/desktop/src/database-template.js";
import { freePort, runtimeEnvironment } from "../../apps/desktop/src/runtime-env.js";

if (!process.argv[2]) throw new Error("pass the unpacked app layer directory");
const dir = resolve(process.argv[2]);
const layer = parseLayerInfo(JSON.parse(await readFile(join(dir, "layer.json"), "utf8")));
const layout = layoutFor(await mkdtemp(resolve(".desktop-smoke-")));
const encryptionKey = randomBytes(32).toString("hex");

function upgrade(origin: string, secret?: string, ticket = ""): Promise<number> {
  return new Promise((done, reject) => {
    const req = request(`${origin}/ws?ticket=${ticket}`, {
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
        "Sec-WebSocket-Version": "13",
        ...(secret ? { "x-ucch-local": secret } : {}),
      },
      signal: AbortSignal.timeout(3000),
    });
    req.once("error", reject);
    req.once("response", (response) => {
      response.resume();
      done(response.statusCode ?? 0);
    });
    req.once("upgrade", (response, socket) => {
      socket.destroy();
      done(response.statusCode ?? 0);
    });
    req.end();
  });
}

async function boot(label: string) {
  const [serverPort, webPort] = await Promise.all([freePort(), freePort()]);
  const secret = randomBytes(32).toString("base64url");
  const env = runtimeEnvironment({ dir, layer, layout, serverPort, webPort, secret, encryptionKey, shellVersion: "0.0.0" });
  const origin = env.server.PUBLIC_WEB_ORIGIN;
  const started = performance.now();
  await prepareDatabase(dir, layout.db);
  const children = (["web", "server"] as const).map((service) =>
    spawn(process.execPath, [join(dir, layer.entries[service])], {
      stdio: "inherit",
      env: { HOME: layout.root, PATH: process.env.PATH, LANG: "C.UTF-8", ...env[service] },
    }),
  );
  const exited = children.map((child) => once(child, "exit"));
  try {
    for (;;) {
      if (performance.now() - started > 30000 || children.some((child) => child.exitCode !== null || child.signalCode)) {
        throw new Error("runtime did not become healthy");
      }
      const ok = await fetch(origin + "/health", { signal: AbortSignal.timeout(1500) }).then((res) => res.ok, () => false);
      if (ok) break;
      await delay(100);
    }
    const readyMs = Math.round(performance.now() - started);
    for (const path of ["/", "/api/me"]) {
      assert.equal((await fetch(origin + path)).status, 403);
      const response = await fetch(origin + path, { headers: { "x-ucch-local": secret } });
      assert.equal(response.status, 200, path);
      assert.notEqual(new URL(response.url).pathname, "/login", "the local user must not be asked to sign in");
      await response.arrayBuffer();
    }
    assert.equal(await upgrade(origin), 403);
    const issued = await fetch(origin + "/api/ws-ticket", { method: "POST", headers: { "x-ucch-local": secret, origin } });
    const { ticket } = (await issued.json()) as { ticket: string };
    assert.equal(await upgrade(origin, secret, ticket), 101);
    await delay(8000);
    const rss = await Promise.all(children.map(async (child) => {
      const status = await readFile(`/proc/${child.pid}/status`, "utf8");
      return Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1]);
    }));
    console.log({ label, readyMs, webKiB: rss[0], serverKiB: rss[1], totalMiB: Math.round((rss[0]! + rss[1]!) / 1024) });
  } finally {
    for (const child of children) child.kill();
    const force = setTimeout(() => children.forEach((child) => child.kill("SIGKILL")), 5000);
    await Promise.all(exited);
    clearTimeout(force);
  }
}

try {
  await boot("first install");
  await boot("restart");
} finally {
  await rm(layout.root, { recursive: true, force: true });
}
