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

  constructor(
    readonly threadId: string,
    private readonly signal: AbortSignal,
    private readonly check: () => Promise<string | null>,
    readonly diagnose: (paths: string[]) => Promise<string>,
    private readonly onError: (error: unknown) => void,
    rounds = 0,
  ) {
    this.#rounds = rounds;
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
    if (this.#finished || this.#rounds >= 2 || this.signal.aborted) return null;
    const round = this.#rounds;
    const report = await this.#run();
    if (!report || this.#finished || this.#rounds !== round) return null;
    this.#rounds++;
    return report;
  }

  async finish(): Promise<CheckResult | undefined> {
    this.#finished = true;
    if (this.signal.aborted) return;
    if (!this.#result?.passed) await this.#run();
    return this.signal.aborted ? undefined : this.#result;
  }
}
