import type { WorkspaceKind } from "./session";

/**
 * The workspaces a person is shown and picks from: all but the skills one.
 * Apart from `session.ts`, which is server-only, so client components can
 * import it.
 */
export function listedWorkspaces<T extends { kind: WorkspaceKind }>(workspaces: readonly T[]): T[] {
  return workspaces.filter((w) => w.kind !== "skills");
}
