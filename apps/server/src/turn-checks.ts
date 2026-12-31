/** One budget shared by the native completion callback and CLI stop hooks.
 * A final check after the last repair records the outcome without prompting again. */
export interface CheckResult {
  rounds: number;
  passed: boolean;
  report?: string;
}

export class TurnChecks {
  #rounds: number;
  #pending?: Promise<string | null> | undefined;
  #result: CheckResult | undefined;
  #finished = false;
  /** Subagents' changes this turn's gate answers for, by child thread. */
  readonly #adopted = new Map<string, { label: string; paths: string[] }>();

  constructor(
    readonly threadId: string,
    private readonly signal: AbortSignal,
    private readonly check: () => Promise<string | null>,
    readonly diagnose: (paths: string[]) => Promise<string>,
    private readonly onError: (error: unknown) => void,
    rounds = 0,
    /** The tree the turn works in: a subagent's changes are only this gate's when made in the same one. */
    readonly tree?: string,
    /** The checks run once the turn has ended (`agent.ts`): nothing here holds it open for them. */
    private readonly after = false,
  ) {
    this.#rounds = rounds;
  }

  /** Whether the turn can still take on a subagent's changes: it has not ended or reached its last check. */
  get open(): boolean {
    return !this.#finished && !this.signal.aborted;
  }

  /**
   * A subagent's changes, for this turn's gate to cover (plan15 Phase 2,
   * parent-gated): the child skips its own gate, and a parent that starts
   * three subagents runs one gate rather than four. False when this turn
   * can no longer check them, and the child should check its own.
   */
  adopt(childThreadId: string, label: string, paths: string[]): boolean {
    if (!this.open) return false;
    const known = this.#adopted.get(childThreadId)?.paths ?? [];
    this.#adopted.set(childThreadId, { label, paths: [...new Set([...known, ...paths])] });
    // The tree moved on since a passing check.
    this.invalidate();
    return true;
  }

  /** The subagents' changes taken on so far, by who made them. */
  get adopted(): { label: string; paths: string[] }[] {
    return [...this.#adopted.values()];
  }

  #run(): Promise<string | null> {
    return this.#pending ??= this.check().then(report => {
      if (this.signal.aborted) return null;
      this.#result = report === null ? undefined : {
        rounds: this.#rounds,
        passed: !report,
        ...(report ? { report } : {}),
      };
      return report;
    }).catch((error: unknown) => {
      this.#result = undefined;
      this.onError(error);
      return null;
    }).finally(() => { this.#pending = undefined; });
  }

  /** A new tool call after a passing Stop hook can change the tree again. */
  invalidate(): void {
    this.#result = undefined;
  }

  async beforeDone(): Promise<string | null> {
    if (this.after || this.#finished || this.#rounds >= 2 || this.signal.aborted) return null;
    const round = this.#rounds;
    const report = await this.#run();
    if (!report || this.#finished || this.#rounds !== round) return null;
    this.#rounds++;
    return report;
  }

  /** The turn ends without its checks: a subagent's changes are no longer its to take on. */
  close(): void {
    this.#finished = true;
  }

  async finish(): Promise<CheckResult | undefined> {
    this.#finished = true;
    if (this.signal.aborted) return;
    if (!this.#result?.passed) await this.#run();
    return this.signal.aborted ? undefined : this.#result;
  }
}
