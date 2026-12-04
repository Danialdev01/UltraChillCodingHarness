import type { GitAuthSource } from "../git-auth.js";
import { repoOfRemote, type PullContext } from "./pulls.js";
import type { FetchLike } from "./types.js";

/**
 * The first account, in the order given, whose server holds the repository
 * `remoteUrl` names and whose token can be read: within each group the
 * preferred account first, then the rest oldest first.
 */
export function pullContextOf(
  remoteUrl: string,
  groups: readonly { sources: readonly GitAuthSource[]; preferred?: string | null }[],
  fetch: FetchLike,
): PullContext | null {
  for (const { sources, preferred } of groups) {
    const ordered = [...sources.filter((s) => s.id === preferred), ...sources.filter((s) => s.id !== preferred)];
    for (const source of ordered) {
      const repo = repoOfRemote(source.baseUrl, remoteUrl);
      if (!repo) continue;
      const token = source.token();
      if (!token) continue;
      return { provider: source.provider, baseUrl: source.baseUrl, token, fetch, repo };
    }
  }
  return null;
}
