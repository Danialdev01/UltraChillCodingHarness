/**
 * Agent runs per workspace, and a way to hold new ones (plan10 D3, G3, G4):
 * a move or switchover pauses the workspace, waits for the runs already
 * going, copies the last changes and only then swaps servers.
 */

export class RunPausedError extends Error {
  readonly code = "EBUSY";
}

export class RunGate {
  private readonly active = new Map<string, number>();
  private readonly paused = new Map<string, string>();
  private readonly idle = new Map<string, Set<() => void>>();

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
