/**
 * What one side of the app (the cloud's page, or this computer's) is told of
 * the other's projects: names, titles and addresses, for its sidebar. No
 * paths, files or ids; opening one is asked of the shell by its hash.
 */

export interface PeerSession {
  hash: string;
  title: string;
  status: string;
  lastActivityAt: string;
}

export interface PeerProject {
  hash: string;
  name: string;
  stack: string | null;
  sessions: PeerSession[];
}

export interface PeerList {
  side: "cloud" | "local";
  /** Why its projects cannot be opened now; null when they can. */
  unavailable: "offline" | "signed-out" | "other-account" | null;
  projects: PeerProject[];
}

/** Where each listed project lives, kept in the shell. */
export type PeerPlaces = Map<string, { workspace: string; kind: string }>;

const HASH = /^[a-z0-9]{6,40}$/i;
const MAX_SESSIONS = 20;

type Get = (path: string) => Promise<unknown>;
interface Workspace { id: string; hash: string; kind?: string; archived?: boolean }
interface Row { hash?: string | null; title?: string | null; status?: string; archivedAt?: string | null; settleState?: string | null; sealed?: boolean; lastActivityAt?: string; project: { id: string } }

/** A server's workspaces: all of them on this computer, the open one on the cloud. */
export async function listProjects(get: Get, which: { workspace: string | null } | "all"): Promise<{ projects: PeerProject[]; places: PeerPlaces; workspaceId: string | null }> {
  const wanted = which === "all" ? null : which.workspace;
  const boot = (await get(`/api/bootstrap${wanted ? `?ws=${encodeURIComponent(wanted)}` : ""}`)) as { workspaces: Workspace[]; activeWorkspaceId: string | null };
  // The hidden skills workspace is reached from Settings → Skills, never listed here.
  const shown = boot.workspaces.filter((w) => w.kind !== "skills");
  const live = shown.filter((w) => !w.archived);
  const open = which === "all" ? live : shown.filter((w) => w.id === boot.activeWorkspaceId);
  const places: PeerPlaces = new Map();
  const projects: PeerProject[] = [];
  for (const workspace of open) {
    const listed = (await get(`/api/workspaces/${workspace.id}/sessions`)) as { projects: { id: string; hash: string; name: string; stack: string | null }[]; sessions: Row[] };
    for (const project of listed.projects) {
      places.set(project.hash, { workspace: workspace.hash, kind: workspace.kind ?? "project" });
      const sessions = listed.sessions
        .filter((s) => s.project.id === project.id && s.hash && !s.archivedAt && !s.sealed && s.settleState !== "settled")
        .sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""))
        .slice(0, MAX_SESSIONS)
        .map((s) => ({ hash: s.hash!, title: s.title ?? "Untitled", status: s.status ?? "idle", lastActivityAt: s.lastActivityAt ?? "" }));
      projects.push({ hash: project.hash, name: project.name, stack: project.stack ?? null, sessions });
    }
  }
  return { projects, places, workspaceId: (live.find((w) => w.id === boot.activeWorkspaceId) ?? live[0])?.id ?? null };
}

/** Resolve the destination here so a remote page can never supply a local URL. */
export async function creationPath(get: Get, workspace: string | null): Promise<string> {
  const boot = await get(`/api/bootstrap${workspace ? `?ws=${encodeURIComponent(workspace)}` : ""}`) as { workspaces: Workspace[]; activeWorkspaceId: string | null };
  const live = boot.workspaces.filter(w => !w.archived && w.kind !== "session" && w.kind !== "skills" && HASH.test(w.hash));
  const target = live.find(w => w.id === boot.activeWorkspaceId) ?? live[0];
  if (!target) throw new Error("Create a project workspace first");
  return `/${target.hash}?newProject=1`;
}

/** The address of a listed project, one of its sessions, or its new-session dialog. Null for anything not listed. */
export function peerPath(places: PeerPlaces, input: unknown): string | null {
  const { project, session, newSession } = (input ?? {}) as { project?: unknown; session?: unknown; newSession?: unknown };
  if (typeof project !== "string" || !HASH.test(project)) return null;
  const place = places.get(project);
  if (!place || !HASH.test(place.workspace)) return null;
  const base = `/${place.workspace}`;
  if (newSession === true) return `${base}?new-session=${project}`;
  if (place.kind === "session") return `${base}/s/${project}`;
  if (session === undefined || session === null) return `${base}/p/${project}`;
  return typeof session === "string" && HASH.test(session) ? `${base}/p/${project}/${session}` : null;
}

const SESSION_PATH = /^\/[a-z0-9]{6,40}\/p\/[a-z0-9]{6,40}\/[a-z0-9]{6,40}$/i;

/** The cloud pages the local page may open: its home, the account's settings, and a session that moved there (plan17 D8). */
export function cloudPath(path: unknown): string {
  return typeof path === "string" && (/^\/(?:setting|admin)\/[a-z-]+$/.test(path) || SESSION_PATH.test(path)) ? path : "/";
}

/** Where the tray's "Move a session to the cloud" leads: the session on screen here, or the one last worked in; null for none. */
export function moveFrom(url: string | null, origin: string, listed: { projects: PeerProject[]; places: PeerPlaces }): string | null {
  const here = url ? URL.parse(url) : null;
  if (here?.origin === origin && SESSION_PATH.test(here.pathname)) return `${here.pathname}?move=1`;
  const latest = listed.projects
    .flatMap((project) => project.sessions.map((session) => ({ project: project.hash, session })))
    .sort((a, b) => b.session.lastActivityAt.localeCompare(a.session.lastActivityAt));
  for (const { project, session } of latest) {
    const path = peerPath(listed.places, { project, session: session.hash });
    if (path && SESSION_PATH.test(path)) return `${path}?move=1`;
  }
  return null;
}

/** The workspace a cloud address is in, so the other side lists the one last open. */
export function workspaceOf(url: string, origin: string): string | null {
  const target = URL.parse(url);
  if (!target || target.origin !== origin) return null;
  const first = target.pathname.split("/")[1] ?? "";
  return /^[a-z0-9]{12}$/.test(first) ? first : null;
}
