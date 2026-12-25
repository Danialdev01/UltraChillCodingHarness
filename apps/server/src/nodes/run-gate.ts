/**
 * Agent runs per workspace, and a way to hold new ones (plan10 D3, G3, G4):
 * a move or switchover pauses the workspace, waits for the runs already
 * going, copies the last changes and only then swaps servers.
 */

export class RunPausedError extends Error {
  readonly code = "EBUSY";
}

/**
 * A turn asked to start on main while a personal device holds the
 * session's runner lease (plan14 §3): deliver it to that device instead.
 */
export class RunElsewhereError extends Error {
  readonly code = "EREMOTE";
  constructor(readonly nodeId: string) {
    super(`this session runs on device ${nodeId}`);
  }
}

/** Where a session's turns run: null for main, else the lease holder's node id. */
export type RunnerLookup = (threadId: string) => Promise<{ holder: string | null }>;

export class RunGate {
  private runnerLookup: RunnerLookup | null = null;
  private readonly active = new Map<string, number>();
  private readonly paused = new Map<string, string>();
  private readonly idle = new Map<string, Set<() => void>>();

  /**
   * Starts a run under every key it could be held by -- its workspace and
   * its project -- or none of them when one is paused.
   */
  enterAll(keys: readonly string[]): () => void {
    for (const key of keys) {
      const reason = this.paused.get(key);
      if (reason) throw new RunPausedError(reason);
    }
    const leave = [...new Set(keys)].map((key) => this.enter(key));
    return () => leave.forEach((done) => done());
  }

  /** Starts a run; the returned function ends it. Throws while the workspace is paused. */
  enter(workspaceId: string): () => void {
    const reason = this.paused.get(workspaceId);
    if (reason) throw new RunPausedError(reason);
    this.active.set(workspaceId, (this.active.get(workspaceId) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.active.get(workspaceId) ?? 1) - 1;
      if (left > 0) {
        this.active.set(workspaceId, left);
        return;
      }
      this.active.delete(workspaceId);
      for (const wake of this.idle.get(workspaceId) ?? []) wake();
      this.idle.delete(workspaceId);
    };
  }

  /** Sync mode's lease lookup (`SyncService.runnerFor`). Without one every turn runs on main. */
  setRunnerLookup(lookup: RunnerLookup | null): void {
    this.runnerLookup = lookup;
  }

  /** Where a session's next turn runs: null for main, else the device holding its lease. */
  async routeTurn(threadId: string): Promise<string | null> {
    return this.runnerLookup ? (await this.runnerLookup(threadId)).holder : null;
  }

  /**
   * Starts a turn of a session on main: refused with `RunElsewhereError` when
   * a device holds the session's lease, then gated like any run.
   */
  async enterTurn(workspaceId: string, threadId: string): Promise<() => void> {
    const holder = await this.routeTurn(threadId);
    if (holder !== null) throw new RunElsewhereError(holder);
    return this.enter(workspaceId);
  }

  count(workspaceId: string): number {
    return this.active.get(workspaceId) ?? 0;
  }

  pause(workspaceId: string, reason: string): void {
    this.paused.set(workspaceId, reason);
  }

  resume(workspaceId: string): void {
    this.paused.delete(workspaceId);
  }

  pausedReason(workspaceId: string): string | null {
    return this.paused.get(workspaceId) ?? null;
  }

  /** Resolves true once no run is going, or false after `timeoutMs`. */
  waitIdle(workspaceId: string, timeoutMs: number): Promise<boolean> {
    if (!this.count(workspaceId)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const set = this.idle.get(workspaceId) ?? new Set();
      const wake = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        set.delete(wake);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      set.add(wake);
      this.idle.set(workspaceId, set);
    });
  }
}
