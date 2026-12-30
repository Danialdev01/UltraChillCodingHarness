/**
 * A repository's address as a name both sides agree on: no scheme, user,
 * token, port or `.git`, in lower case. Null for a path on a disk, which
 * means nothing on another machine.
 */
export function repoKey(url: string | null | undefined): string | null {
  const text = url?.trim();
  if (!text) return null;
  const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,}|localhost):(?!\/\/)(.+)$/.exec(text);
  let host: string;
  let path: string;
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) [, host, path] = scp as unknown as [string, string, string];
  else {
    try {
      const parsed = new URL(text);
      if (parsed.protocol === "file:" || !parsed.hostname) return null;
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return null;
    }
  }
  const clean = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  return clean ? `${host}/${clean}`.toLowerCase() : null;
}
