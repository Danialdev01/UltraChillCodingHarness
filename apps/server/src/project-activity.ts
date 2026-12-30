import { stoppedShort, titleFromPrompt, type DomainEvent, type ProjectActivityState } from "@ucch/protocol";
import type { OpenAsks } from "@ucch/db";
import type { EventBus, Publication } from "./bus.js";
import { awaitsPerson, reduceAsks, touchesAsks } from "./open-asks.js";

/**
 * What a turn's own event says about its project's agent, for the sidebars;
 * null for every event that is not a turn being picked up, started or ended.
 */
export function activityOf(event: DomainEvent): { threadId: string; state: ProjectActivityState } | null {
  switch (event.type) {
    // A send claims the thread (`queued`) before its turn starts.
    case "user.message":
      return { threadId: event.threadId, state: "queued" };
    case "turn.started":
      return { threadId: event.threadId, state: "running" };
    case "turn.paused":
      return { threadId: event.threadId, state: "paused" };
    case "turn.resumed":
      return { threadId: event.threadId, state: "running" };
    // A started turn held back by the server's limits: queued, not running,
    // until it has room again. A turn not yet started is queued already.
    case "agent.queued":
      return event.held ? { threadId: event.threadId, state: "queued" } : null;
    case "agent.admitted":
      return { threadId: event.threadId, state: "running" };
    // Waiting to continue by itself after the server's limits or a restart.
    case "thread.resume_scheduled":
      return event.reason && event.reason !== "limit" ? { threadId: event.threadId, state: "paused" } : null;
    case "thread.resume_cancelled":
      return { threadId: event.threadId, state: "idle" };
    case "agent.turn_completed": {
      if (event.stopReason === "paused" || event.stopReason === "interrupted") return { threadId: event.threadId, state: "paused" };
      // Stopped is the person's own doing, and not marked either way.
      if (event.stopReason === "cancelled") return { threadId: event.threadId, state: "idle" };
      return { threadId: event.threadId, state: stoppedShort(event.stopReason) ? "failed" : "done" };
    }
    case "agent.turn_failed":
      return { threadId: event.threadId, state: "failed" };
    case "turn.dequeued":
      return { threadId: event.threadId, state: "idle" };
    // A prompt holds the turn until someone answers it: the sidebar says so.
    case "agent.permission_requested":
      return { threadId: event.threadId, state: "waiting" };
    case "agent.permission_resolved":
      return { threadId: event.threadId, state: "running" };
    default:
      return null;
  }
}

/**
 * Tells each workspace what its projects' agents are doing, and when a
 * project's stack is detected afresh.
 *
 * A sidebar lists every project in the workspace, and used to subscribe to
 * each one quietly to hear its turns start and end -- one subscription, and
 * one more file watcher, per project per tab. The workspace topic, which
 * every shell holds anyway, now carries just those edges as
 * `project.activity`, and a new stack as `resource.changed` for the
 * project list (its icon).
 *
 * A project never moves between workspaces, so its workspace is looked up
 * once and kept. The lookup is kept as a promise: two events of one project
 * that arrive while it is in flight wait on the same promise and go out in
 * the order they came.
 */
const SESSION_ROWS: ReadonlySet<DomainEvent["type"]> = new Set([
  "thread.created",
  "thread.removed",
  "thread.settled",
  "thread.updated",
  "thread.worktree_ready",
  "thread.worktree_failed",
  "thread.moved",
  "thread.arrived",
]);

type ProjectActivityEvent = Extract<DomainEvent, { type: "project.activity" }>;

/** `waiting` on its own is a prompt heard with no turn known: one is open. */
const isInTurn = (state: ProjectActivityState | null) => state === "queued" || state === "running" || state === "paused" || state === "waiting";

export class ProjectActivityPublisher {
  /** Subagents with a session of their own that are out now; see `#agentsChanged`. */
  #agents = new Set<string>();
  #workspaces = new Map<string, Promise<string | null>>();
  /** Threads with a turn open or something asked: how the turn stands, and what is asked. */
  #threads = new Map<string, { state: ProjectActivityState | null; asks: OpenAsks | null }>();

  constructor(
    private readonly bus: EventBus,
    private readonly workspaceOf: (projectId: string) => Promise<string | null>,
    private readonly onError: (error: unknown) => void = () => {},
  ) {}

  /** Starts listening to the bus; returns the function that stops it. */
  start(): () => void {
    return this.bus.tap((publication) => this.#onPublication(publication));
  }

  #onPublication({ projectId, event }: Publication): void {
    const { activity, asksChanged } = this.#follow(event);
    const stack = event.type === "project.stack_detected";
    // A session coming or going is a row in every sidebar listing the
    // workspace's sessions, not only in the open project's.
    // A message that can name its session may just have done so (the
    // engine titles a placeholder-named thread on its first message): the
    // sidebars read the new title now rather than when the turn ends.
    const sessions =
      SESSION_ROWS.has(event.type) ||
      this.#agentsChanged(event) ||
      asksChanged ||
      (event.type === "user.message" && titleFromPrompt(event.text) !== null);
    if (!activity && !stack && !sessions) return;

    void this.#workspace(projectId).then((workspaceId) => {
      if (!workspaceId) return;
      if (activity) {
        this.bus.publishToWorkspace(workspaceId, { type: "project.activity", projectId, ...activity });
      }
      if (sessions) {
        this.bus.publishToWorkspace(workspaceId, { type: "resource.changed", projectId, resource: "sessions" });
      } else if (stack) {
        this.bus.publishToWorkspace(workspaceId, { type: "resource.changed", projectId, resource: "projects" });
      }
    });
  }

  /**
   * The activity to announce for an event: its own, or `waiting` while the
   * session has something open for its person. An answer to one of two
   * prompts leaves it waiting, and so does a turn that ended on a plan.
   *
   * `asksChanged` when that began or stopped between turns: the row says it
   * too, and a session last heard of before a restart has only the row.
   */
  #follow(event: DomainEvent): { activity: Pick<ProjectActivityEvent, "threadId" | "state" | "ended"> | null; asksChanged: boolean } {
    const own = activityOf(event);
    if (event.type === "thread.removed") this.#threads.delete(event.threadId);
    if (!own && !touchesAsks(event)) return { activity: null, asksChanged: false };
    const threadId = (event as { threadId: string }).threadId;
    const before = this.#threads.get(threadId) ?? { state: null, asks: null };
    // A prompt opening or closing leaves the turn as it was.
    const state = own && own.state !== "waiting" ? own.state : (before.state ?? own?.state ?? null);
    const asks = reduceAsks(before.asks, event);
    const inTurn = isInTurn(state);
    if (inTurn || asks) this.#threads.set(threadId, { state, asks });
    else this.#threads.delete(threadId);

    const waited = awaitsPerson(before.asks, isInTurn(before.state));
    const waiting = state !== "paused" && awaitsPerson(asks, inTurn);
    const between = !inTurn || !isInTurn(before.state);
    const asksChanged = between && (waited !== waiting || event.type === "agent.choice_resolved");
    if (waiting) return { activity: { threadId, state: "waiting", ...(inTurn ? {} : { ended: true as const }) }, asksChanged };
    if (own) return { activity: own, asksChanged };
    return { activity: waited && state ? { threadId, state } : null, asksChanged };
  }

  /**
   * Whether a session's count of running subagents just changed: its row
   * says it is working while any is out, even after its own turn ended. A
   * CLI's built-in subagent ends with its turn and is not counted.
   */
  #agentsChanged(event: DomainEvent): boolean {
    if (event.type === "agent.subagent_started" && event.childThreadId) {
      this.#agents.add(event.subagentId);
      return true;
    }
    return event.type === "agent.subagent_finished" && this.#agents.delete(event.subagentId);
  }

  #workspace(projectId: string): Promise<string | null> {
    let lookup = this.#workspaces.get(projectId);
    if (!lookup) {
      if (this.#workspaces.size > 10_000) this.#workspaces.clear();
      lookup = this.workspaceOf(projectId).catch((error: unknown) => {
        this.onError(error);
        return null;
      });
      // A miss -- a read that failed, a project not there (yet) -- is asked
      // again next time rather than kept.
      void lookup.then((workspaceId) => {
        if (!workspaceId && this.#workspaces.get(projectId) === lookup) this.#workspaces.delete(projectId);
      });
      this.#workspaces.set(projectId, lookup);
    }
    return lookup;
  }
}
