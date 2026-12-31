import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CloudFetch } from "./cloud-session.js";
import type { LocalProject } from "./computer.js";
import type { ProjectLink } from "./native-sync.js";

/**
 * A project whose folder is on this computer, shown in the cloud account
 * (`location: "native"` there). Three things make one: an entry in the cloud,
 * a permission here, and the link between them. The cloud page may ask for
 * one. The person picks the folder and answers for the permission in system
 * dialogs, so the page never learns a path and can allow nothing itself.
 */

/** `normal` asks in the session before risky commands. */
export type FolderAccess = "normal" | "allow_all";

export interface PickedFolder {
  id: string;
  name: string;
  git: boolean;
}

export interface NewLocalProject {
  workspaceId: string;
  name: string;
  sync: boolean;
  source: { kind: "folder"; folder: string; gitInit: boolean } | { kind: "git"; url: string } | { kind: "empty"; gitInit: boolean };
}

export interface MadeProject {
  hash: string;
  workspaceHash: string;
  /** What did not work, though the project is there. */
  notes: string[];
}

export interface LocalProjectDeps {
  cloud: CloudFetch;
  /** The local server, with the secret that lets it change folders and permissions. */
  local: CloudFetch;
  /** The shell's data folder; the links are in it. */
  root: string;
  /** Null while this computer is not linked to the account. */
  identity(): { nodeId: string; owner: string; origin: string } | null;
  pick(title: string): Promise<string | null>;
  isRepo(path: string): Promise<boolean>;
  /** Null when the person says no. */
  ask(project: { name: string; path: string }): Promise<FolderAccess | null>;
  projectsDir(): string;
  open(path: string, gitInit: boolean, create?: { name: string; remote?: string }): Promise<{ hash: string }>;
  projects(): Promise<LocalProject[]>;
  /** Turns file sync on for a project of this computer. */
  sync(hash: string): Promise<unknown>;
  newId(): string;
}

const JSON_TYPE = { "content-type": "application/json" };
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What the page sent, or an error. Nothing here is a path. */
export function parseNewProject(value: unknown): NewLocalProject {
  const v = (value ?? {}) as Record<string, unknown>;
  const s = (v.source ?? {}) as Record<string, unknown>;
  const name = typeof v.name === "string" ? v.name.trim() : "";
  if (typeof v.workspaceId !== "string" || !UUID.test(v.workspaceId)) throw new Error("Choose a workspace");
  if (!name || name.length > 100) throw new Error("Give the project a name of up to 100 characters");
  const base = { workspaceId: v.workspaceId, name, sync: v.sync === true };
  if (s.kind === "folder" && typeof s.folder === "string") return { ...base, source: { kind: "folder", folder: s.folder, gitInit: s.gitInit === true } };
  if (s.kind === "git" && typeof s.url === "string" && s.url.trim() && s.url.length <= 2048) return { ...base, source: { kind: "git", url: s.url.trim() } };
  if (s.kind === "empty") return { ...base, source: { kind: "empty", gitInit: s.gitInit === true } };
  throw new Error("Choose a folder or a repository first");
}

/** A folder name every system takes, from the project's own. */
export function newFolderName(name: string): string {
  const safe = name.normalize("NFC").replace(/[<>:"/\\|?*\p{Cc}]+/gu, "-").replace(/^[\s.-]+|[\s.-]+$/g, "").slice(0, 100);
  return safe && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(safe) ? safe : "project";
}

export class LocalProjects {
  /** Folders the person picked, by the name the page knows them under. */
  readonly #picked = new Map<string, string>();
  #busy = false;

  constructor(private readonly deps: LocalProjectDeps) {}

  get busy(): boolean {
    return this.#busy;
  }

  async choose(): Promise<PickedFolder | null> {
    const path = await this.deps.pick("Choose the project's folder");
    if (!path) return null;
    const id = this.deps.newId();
    if (this.#picked.size >= 20) this.#picked.delete(this.#picked.keys().next().value!);
    this.#picked.set(id, path);
    return { id, name: path.split(/[/\\]/).filter(Boolean).pop() ?? path, git: await this.deps.isRepo(path) };
  }

  /** Null when the person said no to the permission: nothing was made then. */
  create(value: unknown): Promise<MadeProject | null> {
    return this.#one(async () => {
      this.#identity();
      const input = parseNewProject(value);
      const { source } = input;
      const picked = source.kind === "folder" ? this.#picked.get(source.folder) : undefined;
      if (source.kind === "folder" && !picked) throw new Error("Choose the folder again");
      const parent = this.deps.projectsDir();
      const folder = newFolderName(input.name);
      const path = picked ?? join(parent, folder);
      const access = await this.deps.ask({ name: input.name, path });
      if (!access) return null;
      let hash: string;
      if (picked) ({ hash } = await this.deps.open(picked, source.kind === "folder" && source.gitInit));
      else {
        await mkdir(parent, { recursive: true });
        const created = this.deps.open(parent, source.kind === "empty" && source.gitInit, { name: folder, ...(source.kind === "git" ? { remote: source.url } : {}) });
        ({ hash } = await created.catch((error: unknown) => {
          throw /EEXIST|already registered/i.test(text(error)) ? new Error(`There is already a folder at ${path}. Give the project another name, or choose Existing folder.`) : error;
        }));
      }
      try {
        return await this.#share(hash, { ...input, access });
      } catch (error) {
        // The folder and what is in it stay: only the person deletes files.
        throw new Error(picked ? text(error) : `${text(error)} The folder ${path} was made; choose Existing folder to use it.`);
      }
    });
  }

  /** Adds a project that is already on this computer, with its chats. Null when the person said no. */
  add(hash: unknown, workspaceId: unknown): Promise<MadeProject | null> {
    return this.#one(async () => {
      this.#identity();
      if (typeof workspaceId !== "string" || !UUID.test(workspaceId)) throw new Error("Choose a workspace");
      const project = (await this.deps.projects()).find((p) => p.hash === hash);
      if (!project) throw new Error("That project is no longer on this computer");
      const access = await this.deps.ask({ name: project.name, path: project.path });
      if (!access) return null;
      return this.#share(project.hash, { workspaceId, name: project.name.slice(0, 100), sync: false, access });
    });
  }

  /** Allows the account to work in a folder, until it is taken away. */
  async allow(projectId: string, access: FolderAccess): Promise<string> {
    const made = await this.#request<{ grant: { id: string } }>(this.deps.local, "/api/native/delegation/grants", "POST", { projectId, access, askEachTime: false, keep: true, maxConcurrent: 4 });
    return made.grant.id;
  }

  async #share(hash: string, input: { workspaceId: string; name: string; sync: boolean; access: FolderAccess }): Promise<MadeProject> {
    const me = this.#identity();
    const project = (await this.deps.projects()).find((p) => p.hash === hash);
    if (!project) throw new Error("The folder could not be opened");
    const { path, defaultBranch } = await this.#request<{ path: string; defaultBranch?: string }>(this.deps.local, `/api/native/folders/${hash}`);
    const file = join(this.deps.root, "node", "state", "sync", "links", `${hash}.json`);
    await this.#dropStaleLink(file);
    const cloud = await this.#request<{ id: string; hash: string; workspaceHash: string }>(this.deps.cloud, "/api/account/native-projects", "POST", {
      workspaceId: input.workspaceId, nodeId: me.nodeId, name: input.name, ...(defaultBranch ? { defaultBranch } : {}),
    });
    try {
      const link: ProjectLink = { id: cloud.id, hash: cloud.hash, workspaceId: input.workspaceId, path, owner: me.owner, origin: me.origin, native: true };
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, JSON.stringify(link), { flag: "wx", mode: 0o600 });
      try {
        await this.allow(project.id, input.access);
      } catch (error) {
        await rm(file, { force: true });
        throw error;
      }
    } catch (error) {
      await this.#request(this.deps.cloud, `/api/projects/${cloud.hash}`, "DELETE", { name: input.name }).catch(() => {});
      throw error;
    }
    const notes: string[] = [];
    if (project.sessions.length) {
      const sessions = project.sessions.slice(0, 100).map(({ id, title }) => ({ threadId: id, title: title.trim().slice(0, 200) || "Untitled" }));
      await this.#request(this.deps.cloud, `/api/projects/${cloud.hash}/computer-sessions/adopt`, "POST", { nodeId: me.nodeId, sessions })
        .catch((error: unknown) => notes.push(`Its older chats were not added: ${text(error)}`));
    }
    if (input.sync) await this.deps.sync(hash).catch((error: unknown) => notes.push(`File sync was not turned on: ${text(error)}`));
    return { hash: cloud.hash, workspaceHash: cloud.workspaceHash, notes };
  }

  /** A link whose cloud project was deleted stands for nothing. */
  async #dropStaleLink(file: string): Promise<void> {
    const link = await readFile(file, "utf8").then((json) => JSON.parse(json) as ProjectLink, () => null);
    if (!link) return;
    const me = this.#identity();
    if (link.origin === me.origin) {
      if (link.owner !== me.owner) throw new Error("Sign in with the account that linked this folder.");
      const known = await this.deps.cloud(`/api/projects/${encodeURIComponent(link.hash)}`);
      if (known.ok) throw new Error("This folder is already a project in your cloud account.");
      if (known.status !== 404) throw new Error("Your cloud account did not answer. Try again.");
    }
    await rm(file, { force: true });
  }

  #identity() {
    const me = this.deps.identity();
    if (!me) throw new Error("This computer is not linked to your cloud account yet. Open Settings, then This device");
    return me;
  }

  async #one<T>(work: () => Promise<T>): Promise<T> {
    if (this.#busy) throw new Error("Another project is still being added");
    this.#busy = true;
    try {
      return await work();
    } finally {
      this.#busy = false;
    }
  }

  async #request<T>(fetch: CloudFetch, path: string, method = "GET", body?: unknown): Promise<T> {
    const response = await fetch(path, { method, timeoutMs: 60_000, ...(body === undefined ? {} : { headers: JSON_TYPE, body: JSON.stringify(body) }) });
    const answer = (await response.json().catch(() => null)) as (T & { error?: unknown }) | null;
    if (!response.ok || !answer) {
      if (response.status === 404 && path === "/api/account/native-projects" && typeof answer?.error !== "string") throw new Error("Your server needs an update before it can show projects from this computer.");
      throw new Error(typeof answer?.error === "string" ? answer.error : `The server did not answer (HTTP ${response.status})`);
    }
    return answer;
  }
}
