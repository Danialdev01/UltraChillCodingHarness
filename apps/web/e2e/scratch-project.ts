import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { API, COOKIE, api, dispatch } from "./omp-thread";

type Json = Record<string, any>;

/** A request that changes something, as the app's page makes it. */
export async function send(origin: string, method: string, path: string, body: Json = {}): Promise<Json> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { cookie: `ucch_session=${COOKIE}`, origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json().catch(() => ({})) as Promise<Json>;
}

export interface ScratchProject {
  id: string;
  hash: string;
  name: string;
  workspaceHash: string;
  /** Runs git in the project's folder. */
  git(...args: string[]): string;
  file(session: string | null, path: string, content: string): Promise<void>;
  session(title: string, options?: Json): Promise<{ id: string; hash: string; href: string }>;
  remove(): Promise<void>;
}

/**
 * A project of the spec's own, with one commit on `main` and a second branch,
 * `dev`. Its folder is read and written directly: `E2E_WORKSPACES` is the
 * server's WORKSPACE_ROOT.
 */
export async function scratchProject(origin: string): Promise<ScratchProject> {
  const root = process.env.E2E_WORKSPACES;
  if (!root) throw new Error("set E2E_WORKSPACES to the server's WORKSPACE_ROOT");
  const { workspaces } = await api("/api/workspaces");
  const ws = workspaces.find((w: Json) => w.kind === "project" && !w.archived);
  const name = `branches-${Date.now().toString(36)}`;
  const ack = await dispatch(origin, name, { type: "project.create", workspaceId: ws.id, name });
  const created = ack.events.find((e: Json) => e.event.type === "project.created").event;
  const { projectId: id, hash } = created as { projectId: string; hash: string };
  const dir = join(root, id);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=E2E", "-c", "user.email=e2e@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
  for (let i = 0; ; i++) {
    try {
      git("status");
      break;
    } catch (error) {
      if (i > 60) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  const file = async (session: string | null, path: string, content: string) => {
    await send(origin, "PUT", `/api/projects/${hash}/file${session ? `?session=${session}` : ""}`, { path, content });
  };
  git("checkout", "-q", "-B", "main");
  await file(null, "readme.md", "one\ntwo\nthree\n");
  git("add", "-A");
  git("commit", "-q", "-m", "Start");
  git("branch", "-f", "dev");
  return {
    id,
    hash,
    name,
    workspaceHash: ws.hash,
    git,
    file,
    async session(title, options = { baseBranch: "main", ownFolder: true }) {
      const made = await dispatch(origin, `${name}-${title}`, { type: "thread.create", projectId: id, title, ...options });
      const event = made.events.find((e: Json) => e.event.type === "thread.created").event;
      for (let i = 0; i < 60; i++) {
        const { threads } = await api(`/api/projects/${hash}/threads`);
        const thread = threads.find((t: Json) => t.id === event.threadId);
        if (!thread?.branch || thread.worktreeState === "ready") break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      return { id: event.threadId, hash: event.hash, href: `/${ws.hash}/p/${hash}/${event.hash}` };
    },
    remove: async () => {
      await send(origin, "DELETE", `/api/projects/${hash}`, { name, discardChanges: true });
    },
  };
}
