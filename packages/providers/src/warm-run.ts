import type { ChildHandle, OutputLine } from "./process.js";

/** Why a waiting child can no longer be used. */
export type WarmLoss = "exited" | "active" | "disposed";

export interface HeldChild {
  /** Settles once the child is lost while it waits; never after `take`. */
  readonly lost: Promise<WarmLoss>;
  /**
   * The child for a turn to read, with what it printed while it waited ahead
   * of what it prints next. Once; null when it was lost first.
   */
  take(): ChildHandle | null;
  /** Ends a child nobody took; resolves when it has exited. */
  dispose(): Promise<void>;
}

/**
 * Holds a CLI that was started before its prompt (`ClaudeProvider.warm`).
 *
 * Its output is read while it waits, for one reason: a CLI that starts
 * working by itself (`isActive`) is spending the person's plan on something
 * they have not asked for, and is ended at once.
 */
export function holdChild(child: ChildHandle, isActive: (line: string) => boolean): HeldChild {
  const source = child.lines[Symbol.asyncIterator]();
  const held: OutputLine[] = [];
  let state: "waiting" | "taken" | "lost" = "waiting";
  let settle!: (why: WarmLoss) => void;
  const lost = new Promise<WarmLoss>((resolve) => (settle = resolve));
  let next = source.next();

  const lose = (why: WarmLoss) => {
    if (state !== "waiting") return;
    state = "lost";
    // Not SIGTERM: it has nothing to save, and Claude Code takes up to a
    // second over it and adds to the session's transcript on its way out.
    child.signal("SIGKILL");
    settle(why);
  };

  void (async () => {
    while (state === "waiting") {
      let read: IteratorResult<OutputLine>;
      try {
        read = await next;
      } catch {
        return lose("exited");
      }
      // Taken meanwhile: the turn awaits this same read, and has the line.
      if (state !== "waiting") return;
      if (read.done) return lose("exited");
      held.push(read.value);
      if (read.value.stream === "stdout" && isActive(read.value.line)) return lose("active");
      next = source.next();
    }
  })();

  async function* lines(): AsyncGenerator<OutputLine> {
    yield* held;
    for (;;) {
      const read = await next;
      if (read.done) return;
      yield read.value;
      next = source.next();
    }
  }

  return {
    lost,
    take() {
      if (state !== "waiting") return null;
      state = "taken";
      return { ...child, lines: lines() };
    },
    async dispose() {
      if (state === "taken") return;
      lose("disposed");
      await child.exited;
    },
  };
}
