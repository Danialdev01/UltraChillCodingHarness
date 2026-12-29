import { LOCAL_NODE_ID } from "@ucch/protocol";
import { z } from "zod";
import { CLEANUP_AFTER_MS, DRAIN_MS, PlacementError } from "./placement-control.js";
import type { NodeRegistry } from "./registry.js";
import { syncEndpoints, type ReplicaEndpoint, type ReplicationRelay } from "./replication.js";
import type { RunGate } from "./run-gate.js";
import type { StorageResolver } from "./storage.js";
import type { NodeStore } from "./store.js";

/**
 * Moving one project to another server, and deleting what is left behind.
 *
 * The same steps as a workspace's move (`placement-control.ts`), with the
 * project's own id as the placement key: a full copy while work goes on,
 * new runs held and running ones waited for, a last copy, the two compared,
 * and only then the switch. Until the switch the old server has the project,
 * so a failure anywhere before it changes nothing.
 *
 * Its sessions on other servers stay where they are.
 */

export type ProjectMovePhase = "copy" | "drain" | "final" | "swap" | "done" | "failed";

export interface ProjectMoveProgress {
  projectId: string;
  phase: ProjectMovePhase;
  message: string;
  targetNodeId: string;
}

export interface ProjectMoverOptions {
  store: NodeStore;
  registry: NodeRegistry;
  relay: Pick<ReplicationRelay, "endpoint" | "exclusive">;
  resolver: StorageResolver;
  gate: RunGate;
  /** Whether a turn of the project's own server is queued or running, the native loop's included. */
  busy(projectId: string): Promise<boolean>;
  /** Whether a session of it is on its way to another server: its repository is part of that. */
  sessionMoving?(projectId: string): boolean;
  /** Just before the last copy: terminals and dev servers in the project stop writing to it. */
  quiesce(projectId: string): Promise<void>;
  /** The project is on its new server and answers there: worktree links, `.env`, watchers. */
  settled(projectId: string, from: string, to: string): Promise<void>;
  onProgress?(p: ProjectMoveProgress): void;
  audit?(entry: { action: string; projectId: string; userId: string | null; summary: string; details?: Record<string, unknown> }): Promise<void>;
  nodeName(nodeId: string): Promise<string>;
  log?(m: string): void;
  now?: () => number;
  drainMs?: number;
  pollMs?: number;
}

export class ProjectMover {
  readonly #moving = new Map<string, ProjectMoveProgress>();
  #sweeping: Promise<number> | null = null;

  constructor(private readonly options: ProjectMoverOptions) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** The move under way, or the last one's outcome. */
  progress(projectId: string): ProjectMoveProgress | null {
    return this.#moving.get(projectId) ?? null;
  }

  private endpoint(scope: string, nodeId: string, name: string): ReplicaEndpoint {
    const end = this.options.relay.endpoint(scope, nodeId);
    if (!end) throw new PlacementError(`Server “${name}” is offline.`);
    return end;
  }

  async move(projectId: string, targetNodeId: string, userId: string | null): Promise<void> {
    const { store, resolver, gate, relay } = this.options;
    const running = this.#moving.get(projectId);
    if (running && running.phase !== "done" && running.phase !== "failed") throw new PlacementError("This project is already being moved.");
    const target = await this.options.nodeName(targetNodeId);
    const say = (phase: ProjectMovePhase, message: string) => {
      const p = { projectId, phase, message, targetNodeId };
      this.#moving.set(projectId, p);
      this.options.onProgress?.(p);
    };
    say("copy", `Copying to ${target}`);
    try {
      const before = await store.projectPlacement(projectId);
      if (!before) throw new PlacementError("no such project");
      const workspace = await store.placementOf(before.workspaceId);
      if (!workspace) throw new PlacementError("no such workspace");
      const from = before.nodeId ?? workspace.primaryNodeId;
      if (from === targetNodeId) throw new PlacementError("The project is already on that server.");
      if (this.options.sessionMoving?.(projectId)) throw new PlacementError("One of its sessions is being moved. Try again when that is done.");
      if (workspace.placementState === "moving" || workspace.placementState === "failing_over") throw new PlacementError("Its workspace is being moved. Try again when that is done.");
      const source = this.endpoint(projectId, from, await this.options.nodeName(from));
      const sink = this.endpoint(projectId, targetNodeId, target);

      await store.setProjectPlacement(projectId, { placementState: "moving" });
      try {
        // With its workspace's replication held: both would journal the same folders.
        await relay.exclusive(before.workspaceId, async () => {
          const generation = await store.bumpProjectGeneration(projectId);
          const roots = await store.projectRootsOf(projectId);
          // Whatever becomes of this move, a half-made copy does not stay.
          await store.cancelCleanups(projectId, targetNodeId);
          await store.addCleanup({ scope: projectId, nodeId: targetNodeId, roots, deleteAfter: new Date(this.now() + CLEANUP_AFTER_MS) });
          // From nothing: files an earlier copy left there would not be in this one's journal.
          await sink.promote(generation, "secondary");
          await sink.drop(roots);
          await sink.promote(generation, "secondary");
          const first = await syncEndpoints(source, sink, roots, 0, generation);

          say("drain", "Waiting for running agents to finish");
          gate.pause(projectId, `This project is moving to ${target}. Try again in a minute.`);
          try {
            await this.drain(projectId);
            await this.options.quiesce(projectId);
            say("final", "Copying the last changes");
            // Named again: a session may have been made or removed during the first copy.
            const last = await store.projectRootsOf(projectId);
            const copied = await syncEndpoints(source, sink, last, first.seq, generation);
            if (!copied.matched) throw new PlacementError("The copy does not match the original; nothing was switched. Try again.");

            say("swap", `Switching to ${target}`);
            await sink.promote(generation, "primary");
            // Where its workspace is, it follows the workspace again.
            const now = await store.placementOf(before.workspaceId);
            await store.setProjectPlacement(projectId, { nodeId: now?.primaryNodeId === targetNodeId ? null : targetNodeId, placementState: "ok" });
            resolver.forgetProject(projectId);
            await store.cancelCleanups(projectId, targetNodeId);
            await source.promote(generation, "secondary").catch(() => {});
            // One by one, never the folder of worktrees whole: a session put
            // on that server tomorrow has its clone in it.
            const old = await store.projectRootsOf(projectId, { named: true });
            const deleteAfter = new Date(this.now() + CLEANUP_AFTER_MS);
            await store.addCleanup({ scope: projectId, nodeId: from, roots: old, deleteAfter });
            const copy = workspace.secondaryNodeId;
            if (before.nodeId === null && copy && copy !== targetNodeId) await store.addCleanup({ scope: projectId, nodeId: copy, roots: old, deleteAfter });
          } finally {
            gate.resume(projectId);
          }
        });
      } catch (error) {
        const now = await store.projectPlacement(projectId);
        if (now?.placementState === "moving") await store.setProjectPlacement(projectId, { placementState: "ok" });
        resolver.forgetProject(projectId);
        throw error;
      }
      // Moved: what follows makes it comfortable there, and undoes nothing if it fails.
      await this.options.settled(projectId, from, targetNodeId).catch((error: unknown) => this.options.log?.(`after moving project ${projectId}: ${String(error)}`));
      say("done", `Now on ${target}`);
      await this.options.audit?.({ action: "project.move", projectId, userId, summary: `Moved the project to ${target}`, details: { from, to: targetNodeId } });
    } catch (error) {
      say("failed", error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** Until no turn and no agent process works in the project on its own server. */
  private async drain(projectId: string): Promise<void> {
    const until = Date.now() + (this.options.drainMs ?? DRAIN_MS);
    for (;;) {
      if (!this.options.gate.count(projectId) && !(await this.options.busy(projectId))) return;
      if (Date.now() >= until) throw new PlacementError("Agents are still running in this project. Stop them, then move it again.");
      await new Promise((r) => setTimeout(r, this.options.pollMs ?? 1_000));
    }
  }

  /**
   * Deletes old copies whose day is up, and clones of sessions that are
   * gone. One on an offline server waits for it. A copy that is in use again
   * is only forgotten, never deleted.
   */
  sweep(): Promise<number> {
    return (this.#sweeping ??= this.#sweep().finally(() => (this.#sweeping = null)));
  }

  /** The sweep under way, if any. */
  sweeping(): Promise<unknown> {
    return this.#sweeping?.catch(() => {}) ?? Promise.resolve();
  }

  async #sweep(): Promise<number> {
    const { store, relay, resolver } = this.options;
    let removed = 0;
    for (const row of await store.dueCleanups(new Date(this.now()))) {
      // A kept repository's scope is no id, and nothing can want it back.
      const project = z.string().uuid().safeParse(row.scope).success ? await store.projectPlacement(row.scope) : null;
      if (project) {
        const workspace = await store.placementOf(project.workspaceId);
        if (project.placementState === "moving") continue;
        if ((project.nodeId ?? workspace?.primaryNodeId ?? LOCAL_NODE_ID) === row.nodeId) {
          await store.removeCleanup(row.id);
          continue;
        }
      }
      const session = project || !z.string().uuid().safeParse(row.scope).success ? null : await store.placedSession(row.scope);
      if (session?.live && (session.nodeId ?? (await resolver.nodeOfProject(session.projectId))) === row.nodeId) {
        await store.removeCleanup(row.id);
        continue;
      }
      const end = relay.endpoint(row.scope, row.nodeId);
      if (!end) continue;
      try {
        // A node refuses to drop what it believes it is the primary of.
        // Gone for good, nothing will ever write under that key again.
        await end.promote(project?.generation ?? session?.generation ?? Number.MAX_SAFE_INTEGER, "secondary");
        await end.drop(row.roots);
        await store.removeCleanup(row.id);
        removed++;
      } catch (error) {
        this.options.log?.(`could not remove an old copy on ${await this.options.nodeName(row.nodeId)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (removed) resolver.forget();
    return removed;
  }
}
