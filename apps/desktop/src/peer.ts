/** What the shell reads of the servers' addresses: which cloud pages this computer's window may open. */

const SESSION_PATH = /^\/[a-z0-9]{6,40}\/p\/[a-z0-9]{6,40}\/[a-z0-9]{6,40}$/i;

/** The cloud pages the computer's window may open: its home, the account's settings, a project, and a session that moved there (plan17 D8). */
export function cloudPath(path: unknown): string {
  return typeof path === "string" && (/^\/(?:setting|admin)\/[a-z-]+$/.test(path) || SESSION_PATH.test(path)) ? path : "/";
}
