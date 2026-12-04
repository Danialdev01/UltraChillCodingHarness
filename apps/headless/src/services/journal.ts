import { NodeCallError, type Handlers } from "@ucch/node-link";
import { Journals, JournalPathError, type JournalEntry } from "@ucch/workspace-fs";
import type { PlacementState } from "../state.js";

/**
 * The node's side of replication (plan10 G1): its workspaces' change
 * journals in `DATA_DIR/journal/<workspaceId>/`, over `journal.*`.
 * `journal.apply` is fenced like every write; `journal.drop` is refused
 * while this node is the workspace's primary.
 */
export function journalHandlers(options: { workspaceRoot: string; journalDir: string; placements: PlacementState }): Handlers {
  const journals = new Journals(options.workspaceRoot, options.journalDir);
  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (e) {
      if (e instanceof JournalPathError) throw new NodeCallError("EJAIL", e.message);
      throw e;
    }
  };
  return {
    "journal.scan": (p: { workspaceId: string; roots: string[] }) => guard(() => journals.of(p.workspaceId).scan(p.roots)),
    "journal.since": (p: { workspaceId: string; seq: number; limit?: number }) => guard(() => journals.of(p.workspaceId).since(p.seq, p.limit)),
    "journal.blob": (p: { workspaceId: string; path: string; sha256: string }, ctx) =>
      guard(async () => {
        const { stream, size } = await journals.of(p.workspaceId).open(p.path, p.sha256).catch((e: { code?: string; message: string }) => {
          throw new NodeCallError(e.code === "ENOENT" ? "ENOENT" : "EINTERNAL", e.message);
        });
        for await (const chunk of stream) await ctx.out.write(chunk as Buffer);
        return { size };
      }),
    "journal.apply": (p: { workspaceId: string; entries: JournalEntry[] }, ctx) => guard(() => journals.of(p.workspaceId).apply(p.entries, ctx.input)),
    "journal.tree": (p: { workspaceId: string; roots?: string[] }) =>
      guard(async () => {
        const j = journals.of(p.workspaceId);
        return { ...(await j.treeHash(p.roots)), head: await j.head() };
      }),
    "journal.promote": async (p: { workspaceId: string; generation: number; role: "primary" | "secondary" }) => {
      options.placements.set(p.workspaceId, { role: p.role, generation: p.generation });
      return {};
    },
    "journal.drop": (p: { workspaceId: string; roots: string[] }) =>
      guard(async () => {
        if (options.placements.get(p.workspaceId)?.role === "primary") throw new NodeCallError("EBUSY", "this node is the workspace's primary; demote it first");
        const result = await journals.of(p.workspaceId).drop(p.roots);
        journals.forget(p.workspaceId);
        options.placements.delete(p.workspaceId);
        return result;
      }),
  };
}
