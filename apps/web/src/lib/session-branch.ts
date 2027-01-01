import { isSessionBranch } from "@ucch/protocol/plain"

/**
 * The branch to name on screen. A session with a folder of its own works on
 * a branch only UCCH uses (`ucch/*`); people are shown the one it is for.
 */
export function shownBranch(branch: string | null | undefined, base: string | null | undefined): string | null {
  return (branch && isSessionBranch(branch) ? base : branch) ?? null
}
