import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CloudFetch } from "./cloud-session.js";

/** `native`: the cloud project was made for this folder, and is not synced by itself (`local-project.ts`). */
export type ProjectLink = { id: string; hash: string; workspaceId: string; path: string; owner: string; origin: string; native?: true };
type Status = { mode?: string; devices: { nodeId: string; state: string }[]; conflicts: unknown[] };

async function request<T>(fetch: CloudFetch, path: string, payload?: unknown): Promise<T> {
  const response = await fetch(path, payload ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), timeoutMs: 120_000 } : {});
  const data = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? "Unable to reach cloud sync.");
  return data;
}

// The headless process resolves opaque references on this device. Never send
// the user's absolute path to the workspace or accept a path from the page.
export async function nativeSync(deps: {
  cloud: CloudFetch; local: CloudFetch; root: string; nodeId: string; owner: string; origin: string;
}, hash: string, action: "status" | "enable" | "disable", workspaceId?: string) {
  if (!/^[a-z0-9]{6,40}$/i.test(hash) || !["status", "enable", "disable"].includes(action)) throw new Error("Invalid project.");
  const dir = join(deps.root, "node", "state", "sync", "links");
  const file = join(dir, hash + ".json");
  let link = await readFile(file, "utf8").then((json) => JSON.parse(json) as ProjectLink, (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (link && (link.origin !== deps.origin || link.owner !== deps.owner)) throw new Error("Sign in with the account that linked this folder.");
  if (action === "enable") {
    const local = await request<{ path: string; name: string }>(deps.local, "/api/native/folders/" + hash);
    if (!link) {
      if (!workspaceId) throw new Error("Choose a cloud workspace.");
      await mkdir(dir, { recursive: true });
      const { id, hash: target } = await request<{ id: string; hash: string }>(deps.cloud, "/api/project-imports/sync-target", { workspaceId, name: local.name });
      link = { id, hash: target, workspaceId, path: local.path, owner: deps.owner, origin: deps.origin };
      await writeFile(file, JSON.stringify(link), { flag: "wx", mode: 0o600 });
    }
    if (local.path !== link.path) throw new Error("The project folder has moved.");
  }
  if (!link) return { enabled: false, state: "off", conflicts: 0 };
  const url = "/api/projects/" + link.hash + "/sync";
  const nodeId = deps.nodeId;
  let status = await request<Status>(deps.cloud, url);
  const active = status.devices.some((d) => d.nodeId === nodeId);
  if (action === "enable" && !active) status = await request<Status>(deps.cloud, url, { action: status.mode === "native" ? "enable" : "clone", nodeId, localPath: "ucch-native:" + hash });
  if (action === "disable" && active) status = await request<Status>(deps.cloud, url, {
    // Back to a project that is only here; one with a copy on another computer stays synced there.
    action: link.native && status.devices.length === 1 ? "detach" : "remove", nodeId,
  });
  const device = status.devices.find((d) => d.nodeId === nodeId);
  return { enabled: !!device, state: device?.state ?? "off", conflicts: status.conflicts.length, workspaceId: link.workspaceId };
}
