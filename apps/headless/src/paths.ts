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
