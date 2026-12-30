import { repoKey } from "@ucch/protocol/plain";

/**
 * The projects on this computer and the cloud projects they belong to. The
 * app shows the cloud alone; a project is here only so that the account's
 * agents can work on this computer. The two are one project when their
 * repository's address is the same, or when file sync links them.
 */

export interface ComputerSession {
  id: string;
  hash: string;
  title: string;
  branch: string | null;
}

/** As the local server lists it (`/api/native/delegation/projects`). */
export interface LocalProject {
  id: string;
  hash: string;
  name: string;
  path: string;
  repo: string | null;
  cloudProjectId: string | null;
  sessions: ComputerSession[];
}

export interface CloudProject {
  id: string;
  hash: string;
  name: string;
  repoUrl: string | null;
}

export interface ComputerProject extends LocalProject {
  /** The cloud project it belongs to; null for one that is only here. */
  cloud: { hash: string; name: string } | null;
}

type Get = (path: string) => Promise<unknown>;

/** Every project of the account, from each workspace it can open. */
export async function cloudProjects(get: Get): Promise<CloudProject[]> {
  type Boot = { workspaces: { id: string; hash: string; kind?: string; archived?: boolean }[]; activeWorkspaceId: string | null; projects?: CloudProject[] };
  const first = (await get("/api/bootstrap")) as Boot;
  const others = first.workspaces.filter((w) => w.id !== first.activeWorkspaceId && !w.archived && w.kind !== "skills" && w.kind !== "session");
  const rest = await Promise.all(others.map((w) => get(`/api/bootstrap?ws=${encodeURIComponent(w.hash)}`) as Promise<Boot>));
  return [first, ...rest].flatMap((boot) => (boot.projects ?? []).map(({ id, hash, name, repoUrl }) => ({ id, hash, name, repoUrl: repoUrl ?? null })));
}

const same = (local: LocalProject, cloud: CloudProject) =>
  local.cloudProjectId === cloud.id || (local.repo !== null && local.repo === repoKey(cloud.repoUrl));

export function withCloud(local: readonly LocalProject[], cloud: readonly CloudProject[]): ComputerProject[] {
  return local.map((project) => {
    // The sync link was chosen by the person; an address can be shared by several projects.
    const found = cloud.find((c) => c.id === project.cloudProjectId) ?? cloud.find((c) => same(project, c));
    return { ...project, cloud: found ? { hash: found.hash, name: found.name } : null };
  });
}

export const isHere = (cloud: CloudProject, local: readonly LocalProject[]) => local.some((project) => same(project, cloud));

/** A name for the clone's folder that every system takes: the repository's own. */
export function folderName(project: Pick<CloudProject, "name" | "repoUrl">): string {
  const repo = repoKey(project.repoUrl)?.split("/").pop() ?? project.name;
  const safe = repo.replace(/[^\w.-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "").slice(0, 100);
  return safe && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(safe) ? safe : "project";
}

/**
 * Why a folder cannot stand for a cloud project; null when it can. An agent
 * must never work in another repository by mistake. `top`: the folder the
 * repository begins at, when that is not the one picked.
 */
export function folderRefusal(origin: string | null, project: CloudProject, top: string | null = null): string | null {
  const wanted = repoKey(project.repoUrl);
  if (!wanted) return `${project.name} has no Git repository address, so it cannot be matched with a folder. Add a remote to it in the cloud first.`;
  const found = repoKey(origin);
  if (found === wanted) return top ? `That folder is only a part of the project. Choose ${top} instead.` : null;
  return found
    ? `That folder is another repository (${found}). ${project.name} is ${wanted}.`
    : `That folder has no Git remote named origin. Choose a clone of ${wanted}.`;
}
