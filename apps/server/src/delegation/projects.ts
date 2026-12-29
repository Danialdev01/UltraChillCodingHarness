import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { and, eq, exists, inArray, isNull, ne, or } from "drizzle-orm";
import { projects, workspaceMembers, workspaces, type Database } from "@ucch/db";
import { repoKey, type DelegationProject } from "@ucch/protocol";
import { projectRoot } from "../trees.js";
import { originOf, rootsOf } from "./git.js";

/**
 * Which project here is the one the other machine means (plan17 D6): by the
 * sync link, else its repository's address, else its first commits. One that
 * matches is taken. None or several is an answer that lists the choices; it
 * never guesses.
 */

export type FoundProject = { id: string; name: string } | { reason: "no_project" | "many_projects"; message: string; choices: string[] };

export interface ProjectFinderDeps {
  db: Database;
  workspaceRoot: string;
  /** This is a desktop: its projects are folders of the person's own. */
  native: boolean;
  /** On a desktop: where the shell keeps its sync links (`native-sync.ts`), one file per local project's hash. */
  syncLinks?: string | undefined;
}

/** The first commits are read from each project's own repository: asked only when nothing better matched, of at most this many. */
const ROOTS_MAX = 200;

export class ProjectFinder {
  /** A repository's first commits never change. */
  readonly #roots = new Map<string, Promise<string[]>>();

  constructor(private readonly deps: ProjectFinderDeps) {}

  #rootsOf(projectId: string): Promise<string[]> {
    let roots = this.#roots.get(projectId);
    if (!roots) {
      roots = rootsOf(projectRoot(this.deps.workspaceRoot, projectId));
      this.#roots.set(projectId, roots);
      // Nothing committed yet, or its server is away: ask again next time.
      void roots.then((found) => found.length || this.#roots.delete(projectId), () => this.#roots.delete(projectId));
    }
    return roots;
  }

  /** The cloud projects of synced folders here, by local project hash. */
  async #links(): Promise<Map<string, string>> {
    const dir = this.deps.syncLinks;
    const links = new Map<string, string>();
    if (!dir) return links;
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (!/^[a-z0-9]{6,40}\.json$/i.test(name)) continue;
      const link = await readFile(join(dir, name), "utf8").then((text) => JSON.parse(text) as { id?: unknown }, () => null);
      if (typeof link?.id === "string") links.set(name.slice(0, -5), link.id);
    }
    return links;
  }

  /** What names a project of this side's to the other. */
  async describe(projectId: string): Promise<DelegationProject | null> {
    const [row] = await this.deps.db.select({ name: projects.name, hash: projects.hash, repoUrl: projects.repoUrl }).from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!row) return null;
    const cloud = this.deps.native ? (await this.#links()).get(row.hash) : projectId;
    const repo = repoKey(await originOf(projectRoot(this.deps.workspaceRoot, projectId))) ?? repoKey(row.repoUrl);
    return { name: row.name.slice(0, 200), roots: await this.#rootsOf(projectId).catch(() => []), ...(cloud ? { cloudProjectId: cloud } : {}), ...(repo ? { repo } : {}) };
  }

  /** The projects a person may have work done in here. */
  async #candidates(ownerUserId: string) {
    const { db, native } = this.deps;
    return db
      .select({ id: projects.id, name: projects.name, hash: projects.hash, repoUrl: projects.repoUrl, workspace: workspaces.name })
      .from(projects)
      .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
      .where(
        and(
          isNull(workspaces.archivedAt),
          native ? eq(projects.location, "native") : ne(projects.location, "native"),
          or(
            eq(workspaces.ownerUserId, ownerUserId),
            exists(
              db
                .select({ id: workspaceMembers.workspaceId })
                .from(workspaceMembers)
                .where(and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.userId, ownerUserId), inArray(workspaceMembers.role, ["owner", "admin", "member"]))),
            ),
          ),
        ),
      )
      .limit(2_000);
  }

  async find(ownerUserId: string, wanted: DelegationProject): Promise<FoundProject> {
    const all = await this.#candidates(ownerUserId);
    type Candidate = (typeof all)[number];
    const label = (p: Candidate) => (this.deps.native ? p.name : `${p.name} (${p.workspace})`);
    const pick = (matches: Candidate[], by: string): FoundProject | null => {
      if (matches.length === 0) return null;
      if (matches.length === 1) return { id: matches[0]!.id, name: matches[0]!.name };
      return { reason: "many_projects", message: `${matches.length} projects match by ${by}`, choices: matches.slice(0, 50).map(label) };
    };

    if (wanted.cloudProjectId) {
      const links = this.deps.native ? await this.#links() : null;
      const linked = pick(all.filter((p) => (links ? links.get(p.hash) : p.id) === wanted.cloudProjectId), "their sync link");
      if (linked) return linked;
    }
    if (wanted.repo) {
      const same: Candidate[] = [];
      for (const p of all) {
        // A desktop's folder says where it was cloned from; main keeps the address.
        const key = this.deps.native ? repoKey(await originOf(projectRoot(this.deps.workspaceRoot, p.id))) : repoKey(p.repoUrl);
        if (key === wanted.repo) same.push(p);
      }
      const found = pick(same, "repository address");
      if (found) return found;
    }
    if (wanted.roots.length) {
      const same: Candidate[] = [];
      for (const p of all.slice(0, ROOTS_MAX)) {
        const roots = await this.#rootsOf(p.id).catch(() => []);
        if (roots.some((root) => wanted.roots.includes(root))) same.push(p);
      }
      const found = pick(same, "first commit");
      if (found) return found;
    }
    return { reason: "no_project", message: `no project here matches "${wanted.name}"`, choices: all.slice(0, 50).map(label) };
  }
}
