import { chmod, mkdir } from "node:fs/promises";
import { NODE_PATH_TOKENS } from "@ucch/protocol";

/**
 * Puts the node's own paths where main wrote placeholders (plan10 B5): the
 * workspace root, the run's private folder, the materialised login and the
 * bridge relay socket. Anything else in argv and env passes through as is.
 */
export interface NodePaths {
  root: string;
  run: string;
  creds: string | null;
  bridge: string | null;
}

export function substitute(value: string, paths: NodePaths): string {
  let out = value.split(NODE_PATH_TOKENS.root).join(paths.root).split(NODE_PATH_TOKENS.run).join(paths.run);
  if (paths.creds !== null) out = out.split(NODE_PATH_TOKENS.creds).join(paths.creds);
  if (paths.bridge !== null) out = out.split(NODE_PATH_TOKENS.bridge).join(paths.bridge);
  return out;
}

export function substituteAll<T extends readonly string[] | Record<string, string>>(value: T, paths: NodePaths): T {
  if (Array.isArray(value)) return value.map((v) => substitute(v, paths)) as unknown as T;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v as string, paths)])) as T;
}

/** True when a value still holds a placeholder the node could not fill: refuse rather than run with it. */
export function unfilled(value: string): string | null {
  const m = /@@UCCH_[A-Z]+@@/.exec(value);
  return m ? m[0] : null;
}

/**
 * Makes a folder only this user can enter: 0700, tightened again when it
 * already existed (native mode's `<dataDir>/run`, where logins are decrypted
 * in place of the container's `/run/ucch` tmpfs).
 *
 * On Windows there is no chmod (node's only toggles the read-only bit): the
 * folder lives under the user's profile (`%APPDATA%`), whose ACL already
 * keeps other users out, so nothing more is done there.
 */
export async function ensurePrivateDir(dir: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (platform !== "win32") await chmod(dir, 0o700);
}
