import { eq, inArray } from "drizzle-orm";
import { projects, threads, workspaces, type Database } from "@ucch/db";
import type { DockerContainer } from "@ucch/protocol";

/**
 * Names the project and session a container belongs to, so the usage page can
 * say "started by session X in project Y" and link to it. One query each,
 * however many containers there are.
 */
export async function describeContainers(db: Database, containers: DockerContainer[]): Promise<DockerContainer[]> {
  const projectIds = [...new Set(containers.map((c) => c.projectId).filter((id): id is string => Boolean(id)))];
  const threadIds = [...new Set(containers.map((c) => c.threadId).filter((id): id is string => Boolean(id)))];
  if (projectIds.length === 0) return containers;
  const [projectRows, threadRows] = await Promise.all([
    db
      .select({ id: projects.id, name: projects.name, hash: projects.hash, workspaceHash: workspaces.hash, workspaceKind: workspaces.kind })
      .from(projects)
      .innerJoin(workspaces, eq(projects.workspaceId, workspaces.id))
      .where(inArray(projects.id, projectIds)),
    threadIds.length
      ? db.select({ id: threads.id, title: threads.title, hash: threads.hash }).from(threads).where(inArray(threads.id, threadIds))
      : Promise.resolve([] as { id: string; title: string | null; hash: string }[]),
  ]);
  const byProject = new Map(projectRows.map((row) => [row.id, row]));
  const byThread = new Map(threadRows.map((row) => [row.id, row]));
  return containers.map((c) => {
    const project = c.projectId ? byProject.get(c.projectId) : undefined;
    const thread = c.threadId ? byThread.get(c.threadId) : undefined;
    return {
      ...c,
      project: project
        ? { name: project.name, hash: project.hash, workspaceHash: project.workspaceHash, workspaceKind: project.workspaceKind === "session" ? "session" : "project" }
        : null,
      threadTitle: thread?.title ?? null,
      threadHash: thread?.hash ?? null,
    };
  });
}
