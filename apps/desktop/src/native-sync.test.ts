import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { nativeSync } from "./native-sync.js";

it("syncs only on request, reuses its cloud copy and never sends the absolute path", async () => {
  const root = await mkdtemp(join(tmpdir(), "native-sync-"));
  try {
    let copies = 0;
    let enabled = false;
    const answer = (value: unknown) => ({ ok: true, status: 200, json: async () => value });
    const deps: Parameters<typeof nativeSync>[0] = {
      root, owner: "owner", origin: "https://example.test", nodeId: "node",
      local: async () => answer({ path: "/private/folder", name: "folder" }),
      cloud: async (path, init) => {
        if (path.endsWith("sync-target")) {
          copies++;
          return answer({ id: "1", hash: "target" });
        }
        if (init?.body) {
          expect(init.body).not.toContain("/private");
          enabled = JSON.parse(String(init.body)).action === "clone";
        }
        return answer({ devices: enabled ? [{ nodeId: "node", state: "in_sync" }] : [], conflicts: [] });
      },
    };
    expect((await nativeSync(deps, "source", "status")).enabled).toBe(false);
    expect((await nativeSync(deps, "source", "enable", "workspace")).enabled).toBe(true);
    await expect(nativeSync({ ...deps, owner: "other" }, "source", "status")).rejects.toThrow("account");
    expect((await nativeSync(deps, "source", "disable")).enabled).toBe(false);
    expect((await nativeSync(deps, "source", "enable")).enabled).toBe(true);
    expect(copies).toBe(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
