import type { Executor } from "@ucch/agent";
import type { RunEvidence, RunFeature } from "@ucch/protocol";
import type { CheckQueue } from "../turn-scheduler.js";
import { runQueuedCommand } from "../done-gate.js";

/**
 * Who decides that a feature passes (plan15 L2, L5). Never the agent that
 * wrote it: no `run_*` tool sets `passing`, only the verdicts below do.
 *
 * Pluggable: `HarnessEvaluator` below is the harness itself, which runs a
 * feature's acceptance commands and passes it only when every one exits 0.
 * `AgentEvaluator` (`agent-evaluator.ts`, Phase 7) runs it first and then a
 * separate, read-only evaluator agent behind the same interface.
 */
export interface RunEvaluator {
  /**
   * A submitted feature's verdict. `pending` leaves it `submitted` -- for an
   * evaluator that can check what this one cannot (a browser), or for the
   * person -- and is never a pass.
   */
  evaluateFeature(input: FeatureEvaluation): Promise<FeatureVerdict>;
  /**
   * The end-of-run pass, once every feature passes: anything that broke
   * since it passed fails again with a repro, and the run goes on.
   */
  evaluateRun(input: RunEvaluation): Promise<RunVerdict>;
  /** An evaluator session's own tools (`run_feature_verdict`, `run_evidence_command`); absent: there are none. */
  call?(threadId: string, name: string, args: Record<string, unknown>): Promise<{ text: string } | { error: string }>;
  /** The evaluator session a thread is, if it is one: its turns are read-only, with the evaluator's tools. */
  session?(threadId: string): { browser: boolean } | null;
  /** A contract before work (plan15 L5c); absent: contracts are not reviewed. */
  reviewContract?(input: { run: RunInfo; feature: RunFeature; executor: Executor; contract: string; signal: AbortSignal }): Promise<
    { decision: "approved" | "amended"; contract: string; notes: string; deliberationId: string } | { error: string }
  >;
}

export interface RunInfo {
  id: string;
  threadId: string;
  projectId: string;
  goal: string;
  evaluate: "per_feature" | "end" | "both";
  /** Whose subscriptions pay for an evaluator session: the person who started the run. */
  subject?: string | null;
}

/** An acceptance command the harness ran, with its output: what an evaluator session is shown and may cite. */
export interface CommandRun {
  command: string;
  exitCode: number;
  output: string;
}

export interface FeatureEvaluation {
  run: RunInfo;
  feature: RunFeature;
  /** The owner thread's work tree. */
  executor: Executor;
  /** The work tree as a commit now (`git stash create`, else HEAD): what the verdict is about. */
  checkpoint: string | null;
  signal: AbortSignal;
}

export type FeatureVerdict =
  | { verdict: "pass"; evidence: RunEvidence; ran?: CommandRun[] }
  | { verdict: "fail"; repro: string; evidence?: RunEvidence; ran?: CommandRun[] }
  | { verdict: "pending"; reason: string; ran?: CommandRun[] };

export interface RunEvaluation {
  run: RunInfo;
  features: RunFeature[];
  executor: Executor;
  checkpoint: string | null;
  signal: AbortSignal;
}

/**
 * `failing` empty on a run that did not pass: the evaluation could not be
 * finished (no verdict), so the run waits for the person rather than loop.
 */
export type RunVerdict =
  | { passed: true; summary: string }
  | { passed: false; summary: string; failing: { featureId: string; repro: string }[] };

const OUTPUT_TAIL = 1_500;

/**
 * The default: a feature's `acceptance.commands`, each through the server's
 * check queue at the done gate's priority. All exit 0: passing, with the
 * commands as evidence. One fails: failing, with its output's tail as the
 * repro. A feature that needs a browser, or names no command, waits for an
 * evaluator that can judge it.
 */
export class HarnessEvaluator implements RunEvaluator {
  constructor(private readonly options: { queue?: CheckQueue | undefined; timeoutMs?: number; now?: () => Date } = {}) {}

  async evaluateFeature({ feature, executor, checkpoint, signal }: FeatureEvaluation): Promise<FeatureVerdict> {
    if (feature.acceptance.browser) return { verdict: "pending", reason: "it needs checking in a browser, which only the evaluator agent does" };
    if (feature.acceptance.commands.length === 0) return { verdict: "pending", reason: "it names no acceptance command to run" };
    const ran: CommandRun[] = [];
    for (const command of feature.acceptance.commands) {
      const outcome = await runQueuedCommand(executor, command, { queue: this.options.queue, signal, ...(this.options.timeoutMs ? { timeoutMs: this.options.timeoutMs } : {}) });
      ran.push({ command, exitCode: outcome.exitCode, output: outcome.output });
      if (outcome.exitCode !== 0) {
        const tail = outcome.output.trim().slice(-OUTPUT_TAIL);
        return {
          verdict: "fail",
          repro: `\`${command}\` exited ${outcome.exitCode}.${tail ? `\n${tail}` : ""}`,
          evidence: this.#evidence(checkpoint, ran),
          ran,
        };
      }
    }
    return { verdict: "pass", evidence: this.#evidence(checkpoint, ran), ran };
  }

  async evaluateRun(input: RunEvaluation): Promise<RunVerdict> {
    const failing: { featureId: string; repro: string }[] = [];
    for (const feature of input.features) {
      if (feature.acceptance.commands.length === 0) continue;
      const verdict = await this.evaluateFeature({ ...input, feature: { ...feature, acceptance: { ...feature.acceptance, browser: false } } });
      if (verdict.verdict === "fail") failing.push({ featureId: feature.id, repro: verdict.repro });
    }
    if (failing.length > 0) {
      return { passed: false, failing, summary: `${failing.length} feature${failing.length === 1 ? "" : "s"} failed the end-of-run check again.` };
    }
    return { passed: true, summary: `All ${input.features.length} features pass, and their acceptance commands still pass at the end of the run.` };
  }

  #evidence(checkpoint: string | null, ran: CommandRun[]): RunEvidence {
    return { by: "harness", at: (this.options.now?.() ?? new Date()).toISOString(), checkpoint, commands: ran.map(({ command, exitCode }) => ({ command, exitCode })) };
  }
}
