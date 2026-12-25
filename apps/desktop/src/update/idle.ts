/**
 * When the app layer may be swapped (plan 14 §6): no turn running and no
 * terminal input for 60 s, or at once when the window is hidden (and still
 * no turn is running: a hidden window may be driving a long agent run).
 *
 * The runtime reports activity to the shell over its utility-process port:
 * `turn-start` / `turn-end` with a thread id, and `input` for terminal
 * keystrokes. A runtime restart clears the running turns.
 */

export type ActivityMessage =
  | { type: "turn-start"; threadId: string }
  | { type: "turn-end"; threadId: string }
  | { type: "input" }
  | { type: "reset" };

export const IDLE_AFTER_MS = 60_000;

export class IdleTracker {
  readonly #now: () => number;
  readonly #quietMs: number;
  readonly #turns = new Set<string>();
  #lastInput: number;
  #hidden = false;

  constructor(options: { now?: () => number; quietMs?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#quietMs = options.quietMs ?? IDLE_AFTER_MS;
    this.#lastInput = this.#now();
  }

  /** Applies one message from the runtime; anything unknown is ignored. */
  onMessage(message: unknown): void {
    const m = message as Partial<ActivityMessage> | null;
    if (!m || typeof m !== "object") return;
    switch (m.type) {
      case "turn-start":
        if (typeof m.threadId === "string") this.#turns.add(m.threadId);
        this.#lastInput = this.#now();
        break;
      case "turn-end":
        if (typeof m.threadId === "string") this.#turns.delete(m.threadId);
        this.#lastInput = this.#now();
        break;
      case "input":
        this.#lastInput = this.#now();
        break;
      case "reset":
        this.#turns.clear();
        break;
    }
  }

  setHidden(hidden: boolean): void {
    this.#hidden = hidden;
  }

  get runningTurns(): number {
    return this.#turns.size;
  }

  /** `asked`: the person asked for the update, so only a running turn holds it back. */
  isIdle(asked = false): boolean {
    if (this.#turns.size > 0) return false;
    return asked || this.#hidden || this.#now() - this.#lastInput >= this.#quietMs;
  }
}
