import { randomUUID } from "node:crypto";
import type { Executor } from "@ucch/agent";
import {
  pickModels,
  PICK_REASONS,
  runContractFile,
  type CatalogueModel,
  type DomainEvent,
  type PickHarness,
  type ProviderId,
  type RunEvaluationScope,
  type RunFeature,
} from "@ucch/protocol";
import { applyProjection } from "../engine.js";
import type { EventStore } from "../eventstore.js";
import { clip, fencedJson, pickedModel, quoted } from "../deliberations.js";
import { runQueuedCommand } from "../done-gate.js";
import type { ManagedAgent, RunOutcome } from "../subagents.js";
import type { CheckQueue } from "../turn-scheduler.js";
import { smokeCommand } from "./session-start.js";
import type { CommandRun, FeatureEvaluation, FeatureVerdict, RunEvaluation, RunEvaluator, RunInfo, RunVerdict } from "./evaluator.js";
import { checkVerdict, type CheckedVerdict, type EvidenceResolver } from "./verdict.js";

/**
 * The separate evaluator (plan15 L5): a read-only child session of the run's
 * thread, started by the harness -- never by the agent -- that judges a
 * submitted feature and ends with `run_feature_verdict`.
 *
 * Cheap checks first (L5d): the harness runs the feature's acceptance
 * commands, and a failing one fails the feature with no model asked. Only
 * then does an evaluator session start, and only where the run's `evaluate`
 * setting asks for one now:
 *
 * - `end` (the default): per feature for `ui` features and those checked in
 *   a browser; the rest pass on their commands and are judged in one batch
 *   by the end-of-run pass, which also looks for regressions.
 * - `per_feature`: every feature on submission; the end pass is the harness's.
 * - `both`: every feature on submission, and the end-of-run batch too.
 *
 * A feature the harness cannot decide (no command, or a browser check) is
 * always judged on submission: nothing else would.
 *
 * The session prefers a model of another vendor than the one that wrote the
 * code (`pickModels`, as a reviewer is picked), and falls back to the same
 * model with a fresh context. It is read-only on code -- Claude Code without
 * its edit tools, Codex in a read-only sandbox -- has the browser tools when
 * the feature is checked in one, and runs commands through
 * `run_evidence_command`, whose outputs (kept with their exit code) are what
 * a pass must cite.
 */

/** Starts an evaluator's child session: the agent reactor's, bound once it exists. */
export interface EvaluatorHost {
  /** What the subject could run a session on now, with the models each offers. */
  harnesses(subject: string): Promise<PickHarness[]>;
  catalogue(): Promise<CatalogueModel[]>;
  start(request: EvaluatorStart): Promise<ManagedAgent | { error: string }>;
}

export interface EvaluatorStart {
  parentThreadId: string;
  subject: string;
  /** The parent's turn its card is drawn under. */
  turnId: string;
  deliberationId: string;
  description: string;
  model?: string | undefined;
  author: { provider: ProviderId; model: string | null };
  signal: AbortSignal;
  /** The feature is checked in a browser: the session gets the browser tools. */
  browser: boolean;
}

/** Where an evaluator's command outputs are kept, and found again when a verdict cites them. */
export interface EvidenceStore {
  store(input: { threadId: string; turnId: string | null; tool: string; title: string; text: string; exitCode?: number }): Promise<{ id: string }>;
  evidence(threadId: string, outputId: string): Promise<{ title: string; exitCode: number | null } | null>;
}

export interface AgentEvaluatorOptions {
  store: Pick<EventStore, "append" | "threadHistory">;
  /** The cheap checks, first: normally `HarnessEvaluator`. */
  harness: RunEvaluator;
  outputs?: EvidenceStore | undefined;
  queue?: CheckQueue | undefined;
  /** How long one evaluator session may take. */
  timeoutMs?: number;
  /** How long a contract review may take. */
  contractTimeoutMs?: number;
  commandTimeoutMs?: number;
  now?: () => Date;
  onError: (error: unknown) => void;
}

const SESSION_MS = 20 * 60_000;
const CONTRACT_MS = 8 * 60_000;
const DIFF_CHARS = 40_000;
const OUTPUT_TAIL = 2_000;

interface Session {
  runId: string;
  scope: RunEvaluationScope;
  featureIds: string[];
  executor: Executor;
  since: Date;
  browser: boolean;
  signal: AbortSignal;
  verdicts: Map<string, CheckedVerdict>;
}

export type ContractReview =
  | { decision: "approved" | "amended"; contract: string; notes: string; deliberationId: string }
  | { error: string };

/** Who evaluates the author's work: another vendor where one is ready, else the same model afresh. */
export function pickEvaluator(
  author: { provider: ProviderId; model: string | null },
  available: readonly PickHarness[],
  catalogue: readonly CatalogueModel[],
): { model: string | undefined; reason: string; crossVendor: boolean } {
  const [pick] = pickModels({ role: "reviewer", author, count: 1, explicit: [], available, catalogue, preference: "auto" });
  const reason = pick?.reason ?? PICK_REASONS.onlySame;
  return {
    model: pick ? pickedModel(pick, author) : pickedModel({ model: null }, author),
    reason: pick?.model ? reason : "the same model, with a fresh context",
    crossVendor: reason === PICK_REASONS.otherVendor,
  };
}

/** Whether a submitted feature is judged by an evaluator session now, rather than its commands alone. */
export function judgedOnSubmit(evaluate: RunInfo["evaluate"], feature: RunFeature, harness: FeatureVerdict): boolean {
  if (harness.verdict === "fail") return false;
  // Nothing but an evaluator can decide it.
  if (harness.verdict === "pending") return true;
  if (evaluate === "per_feature" || evaluate === "both") return true;
  return feature.category === "ui" || feature.acceptance.browser;
}

/** Whether the end-of-run pass has an evaluator session judge every feature. */
export function judgedAtEnd(evaluate: RunInfo["evaluate"]): boolean {
  return evaluate === "end" || evaluate === "both";
}

export class AgentEvaluator implements RunEvaluator {
  readonly #sessions = new Map<string, Session>();
  #host: EvaluatorHost | undefined;

  constructor(private readonly options: AgentEvaluatorOptions) {}

  /** The agent reactor, once it exists. Until then, and without it, only the harness judges. */
  bind(host: EvaluatorHost): void {
    this.#host = host;
  }

  #now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /** An evaluator's session, for its turn's tools: the browser when its feature needs one. */
  session(threadId: string): { browser: boolean; scope: RunEvaluationScope } | null {
    const session = this.#sessions.get(threadId);
    return session ? { browser: session.browser, scope: session.scope } : null;
  }

  // -- Judging -----------------------------------------------------------------

  async evaluateFeature(input: FeatureEvaluation): Promise<FeatureVerdict> {
    // The commands first, even for a feature checked in a browser.
    const harness = await this.options.harness.evaluateFeature({
      ...input,
      feature: { ...input.feature, acceptance: { ...input.feature.acceptance, browser: false } },
    });
    if (!judgedOnSubmit(input.run.evaluate, input.feature, harness)) return harness;
    if (!this.#host || !input.run.subject) {
      return harness.verdict === "pass" && !input.feature.acceptance.browser && input.feature.category !== "ui"
        ? harness
        : { verdict: "pending", reason: "it needs the evaluator, which this server cannot start" };
    }
    const ran = harness.ran ?? [];
    const judged = await this.#judge(input.run, {
      scope: "feature",
      features: [input.feature],
      executor: input.executor,
      signal: input.signal,
      browser: input.feature.acceptance.browser,
      brief: async (ids) => featureBrief(input.run, input.feature, {
        diff: await diffSince(input.executor, input.feature.claimCheckpoint, input.checkpoint),
        contract: await input.executor.readFile(runContractFile(input.run.id, input.feature.id)).catch(() => null),
        smoke: await smokeCommand(input.executor),
        ran: ran.map((item, index) => ({ ...item, id: ids[index] ?? null })),
      }),
      ran,
    });
    if ("error" in judged) return { verdict: "pending", reason: judged.error };
    const verdict = judged.verdicts.get(input.feature.id);
    if (!verdict) return { verdict: "pending", reason: "the evaluator ended without a verdict" };
    if (verdict.verdict === "fail") return { verdict: "fail", repro: verdict.repro || "The evaluator failed it." };
    return {
      verdict: "pass",
      evidence: {
        by: `evaluator:${judged.provider}${judged.model ? `/${judged.model}` : ""}`.slice(0, 80),
        at: this.#now().toISOString(),
        checkpoint: input.checkpoint,
        verdictId: judged.deliberationId,
        ...(ran.length ? { commands: ran.map(({ command, exitCode }) => ({ command, exitCode })) } : {}),
      },
    };
  }

  async evaluateRun(input: RunEvaluation): Promise<RunVerdict> {
    const harness = await this.options.harness.evaluateRun(input);
    if (!harness.passed || !judgedAtEnd(input.run.evaluate) || !this.#host || !input.run.subject) return harness;
    const base = input.features.map((feature) => feature.claimCheckpoint).find(Boolean) ?? null;
    const judged = await this.#judge(input.run, {
      scope: "end",
      features: input.features,
      executor: input.executor,
      signal: input.signal,
      browser: input.features.some((feature) => feature.acceptance.browser),
      brief: async () => endBrief(input.run, input.features, {
        diff: await diffSince(input.executor, base, input.checkpoint),
        smoke: await smokeCommand(input.executor),
      }),
      ran: [],
    });
    if ("error" in judged) return { passed: false, failing: [], summary: `The end-of-run evaluation could not finish: ${judged.error}` };
    const missing = input.features.filter((feature) => !judged.verdicts.has(feature.id)).map((feature) => feature.id);
    const failing = [...judged.verdicts.values()].filter((verdict) => verdict.verdict === "fail").map((verdict) => ({ featureId: verdict.featureId, repro: verdict.repro || "The end-of-run evaluator failed it." }));
    if (failing.length > 0) return { passed: false, failing, summary: `The end-of-run evaluator failed ${failing.length} feature${failing.length === 1 ? "" : "s"}.` };
    if (missing.length > 0) return { passed: false, failing: [], summary: `The end-of-run evaluator gave no verdict for ${missing.join(", ")}.` };
    return { passed: true, summary: `${harness.summary} The end-of-run evaluator passed all ${input.features.length}.` };
  }

  /**
   * A contract before work (plan15 L5c): one short evaluator pass that
   * approves it or answers with an amended one. The harness writes the
   * agreed version; the evaluator itself writes nothing.
   */
  async reviewContract(input: { run: RunInfo; feature: RunFeature; executor: Executor; contract: string; signal: AbortSignal }): Promise<ContractReview> {
    if (!this.#host || !input.run.subject) return { error: "the evaluator cannot be started on this server" };
    const timeout = AbortSignal.timeout(this.options.contractTimeoutMs ?? CONTRACT_MS);
    const judged = await this.#judge(input.run, {
      scope: "contract",
      features: [input.feature],
      executor: input.executor,
      signal: AbortSignal.any([input.signal, timeout]),
      browser: false,
      brief: async () => contractBrief(input.run, input.feature, input.contract, await smokeCommand(input.executor)),
      ran: [],
      answer: (text) => {
        const block = fencedJson(text, "ucch-contract") as { decision?: unknown; contract?: unknown; notes?: unknown } | null;
        if (!block || (block.decision !== "approve" && block.decision !== "amend")) return null;
        const amended = typeof block.contract === "string" && block.contract.trim() ? block.contract.trim() : null;
        return {
          decision: block.decision === "amend" && amended ? ("amended" as const) : ("approved" as const),
          contract: block.decision === "amend" && amended ? `${amended}\n` : input.contract,
          notes: typeof block.notes === "string" ? block.notes.trim().slice(0, 2_000) : "",
        };
      },
    });
    if ("error" in judged) return judged;
    if (!judged.answer) return { error: "the evaluator did not answer with a ucch-contract block" };
    return { ...judged.answer, deliberationId: judged.deliberationId };
  }

  /**
   * One evaluator session, to its verdicts: picked, started, briefed, nudged
   * once if it ends without them, recorded, and closed. Its cost is the run's.
   */
  async #judge<A>(
    run: RunInfo,
    job: {
      scope: RunEvaluationScope;
      features: RunFeature[];
      executor: Executor;
      signal: AbortSignal;
      browser: boolean;
      /** The task, given the `out_…` ids the harness's own command outputs were kept under. */
      brief(ids: (string | null)[]): Promise<string>;
      ran: CommandRun[];
      /** A session that answers in text (a contract) rather than with verdicts. */
      answer?: (text: string) => A | null;
    },
  ): Promise<{ deliberationId: string; provider: ProviderId; model: string | null; verdicts: Map<string, CheckedVerdict>; answer: A | null } | { error: string }> {
    const host = this.#host!;
    const subject = run.subject!;
    const history = (await this.options.store.threadHistory(run.threadId)).map((row) => row.event);
    const started = history.findLast((event): event is Extract<DomainEvent, { type: "turn.started" }> => event.type === "turn.started");
    if (!started) return { error: "the run's thread has no turn to hang the evaluator on" };
    const author = { provider: (started.provider ?? "claude") as ProviderId, model: started.model ?? null };
    const [available, catalogue] = await Promise.all([host.harnesses(subject).catch(() => []), host.catalogue().catch(() => [])]);
    const pick = pickEvaluator(author, available, catalogue);

    const deliberationId = randomUUID();
    const controller = new AbortController();
    const signal = AbortSignal.any([job.signal, controller.signal, AbortSignal.timeout(this.options.timeoutMs ?? SESSION_MS)]);
    const agent = await host.start({
      parentThreadId: run.threadId,
      subject,
      turnId: started.turnId,
      deliberationId,
      description: job.scope === "contract" ? `Evaluator: contract of ${job.features[0]?.id}` : job.scope === "end" ? "Evaluator: end of run" : `Evaluator: ${job.features[0]?.id}`,
      model: pick.model,
      author,
      signal,
      browser: job.browser,
    });
    if ("error" in agent) return { error: `the evaluator could not start: ${agent.error}` };

    const session: Session = {
      runId: run.id,
      scope: job.scope,
      featureIds: job.features.map((feature) => feature.id),
      executor: job.executor,
      since: this.#now(),
      browser: job.browser,
      signal,
      verdicts: new Map(),
    };
    this.#sessions.set(agent.childThreadId, session);
    const append = (events: DomainEvent[]) =>
      this.options.store.append({ projectId: run.projectId, threadId: run.threadId }, events, (tx) => applyProjection(tx, events, null));
    let costUsd = 0;
    let answer: A | null = null;
    try {
      await append([{
        type: "agent.evaluation_started",
        threadId: run.threadId,
        deliberationId,
        runId: run.id,
        scope: job.scope,
        ...(job.scope !== "end" && job.features[0] ? { featureId: job.features[0].id } : {}),
        evaluator: { subagentId: agent.subagentId, childThreadId: agent.childThreadId, provider: agent.provider, model: agent.model, reason: pick.reason },
        at: this.#now().toISOString(),
      }]);
      // The harness's own runs, kept as this session's evidence.
      const ids: (string | null)[] = [];
      for (const ran of job.ran) {
        const kept = await this.options.outputs?.store({ threadId: agent.childThreadId, turnId: null, tool: "run_acceptance", title: ran.command, text: ran.output || "(no output)", exitCode: ran.exitCode }).catch((error: unknown) => {
          this.options.onError(error);
          return null;
        });
        ids.push(kept?.id ?? null);
      }
      const owed = () => session.featureIds.filter((id) => !session.verdicts.has(id));
      const spend = (outcome: RunOutcome) => {
        if (outcome.kind === "done") costUsd += outcome.costUsd;
        return outcome;
      };
      let outcome = spend(await agent.turn(await job.brief(ids)));
      if (job.answer) {
        answer = outcome.kind === "done" ? job.answer(outcome.text) : null;
        if (!answer && outcome.kind === "done" && !signal.aborted) {
          outcome = spend(await agent.turn("End with the ucch-contract block now, exactly as asked: approve, or amend with the whole contract."));
          answer = outcome.kind === "done" ? job.answer(outcome.text) : null;
        }
      } else if (owed().length > 0 && outcome.kind === "done" && !signal.aborted) {
        outcome = spend(await agent.turn(`You ended without a verdict for ${owed().join(", ")}. Call run_feature_verdict for ${owed().length === 1 ? "it" : "each"} now; gather the evidence first with run_evidence_command or the browser if you have none.`));
      }
      await agent.end().catch(this.options.onError);

      // Recorded per feature; the last record closes the row and carries the cost.
      const records: DomainEvent[] = [];
      const base = { threadId: run.threadId, deliberationId, runId: run.id, scope: job.scope, at: this.#now().toISOString() };
      if (job.scope === "contract") {
        const contract = answer as { decision: "approved" | "amended"; notes: string } | null;
        records.push({
          type: "agent.evaluation_recorded", ...base, featureId: job.features[0]!.id, verdict: contract ? "pass" : "none", criteria: [],
          ...(contract ? { contract: contract.decision } : {}), ...(contract?.notes ? { repro: contract.notes.slice(0, 4_000) } : {}), costUsd: 0, final: false,
        });
      } else {
        for (const feature of job.features) {
          const verdict = session.verdicts.get(feature.id);
          records.push({
            type: "agent.evaluation_recorded", ...base, featureId: feature.id, verdict: verdict?.verdict ?? "none",
            criteria: verdict?.criteria ?? [], ...(verdict?.repro ? { repro: verdict.repro.slice(0, 4_000) } : {}), costUsd: 0, final: false,
          });
        }
      }
      const last = records.at(-1);
      if (last?.type === "agent.evaluation_recorded") records[records.length - 1] = { ...last, costUsd, final: true };
      await append(records);
      if (outcome.kind !== "done" && session.verdicts.size === 0 && !answer) {
        return { error: outcome.kind === "cancelled" ? "the evaluator was stopped" : `the evaluator failed: ${outcome.error}` };
      }
      return { deliberationId, provider: agent.provider, model: agent.model, verdicts: session.verdicts, answer };
    } catch (error) {
      await append([{ type: "agent.deliberation_cancelled", threadId: run.threadId, deliberationId, by: signal.aborted ? "timeout" : "parent" }]).catch(this.options.onError);
      throw error;
    } finally {
      controller.abort();
      agent.stop();
      await agent.end().catch(this.options.onError);
      this.#sessions.delete(agent.childThreadId);
    }
  }

  // -- The evaluator's tools -------------------------------------------------------

  /** `run_feature_verdict` and `run_evidence_command`, from an evaluator's session only. */
  async call(threadId: string, name: string, args: Record<string, unknown>): Promise<{ text: string } | { error: string }> {
    const session = this.#sessions.get(threadId);
    if (!session) return { error: "this session is not a run's evaluator" };
    if (session.scope === "contract") return { error: "this is a contract review: answer with the ucch-contract block" };
    if (name === "run_evidence_command") return this.#evidenceCommand(threadId, session, args);
    if (name !== "run_feature_verdict") return { error: `there is no evaluator tool called ${JSON.stringify(name)}` };
    const checked = await checkVerdict(args, { featureIds: session.featureIds }, this.#resolver(threadId, session));
    if (!checked.ok) return { error: checked.error };
    const verdict = checked.verdict;
    session.verdicts.set(verdict.featureId, verdict);
    const owed = session.featureIds.filter((id) => !session.verdicts.has(id));
    return {
      text: [
        `Recorded: ${verdict.featureId} ${verdict.verdict === "pass" ? "passes" : "fails"}.`,
        verdict.downgraded ? `You said pass, but ${verdict.below.join(", ")} is below its threshold, so it fails.` : "",
        owed.length ? `Still to judge: ${owed.join(", ")}.` : "That is every verdict: end your turn.",
      ].filter(Boolean).join(" "),
    };
  }

  #resolver(threadId: string, session: Session): EvidenceResolver {
    const outputs = this.options.outputs;
    return {
      since: session.since,
      output: async (id) => (outputs ? outputs.evidence(threadId, id).catch(() => null) : null),
      file: async (path) => {
        try {
          const result = await session.executor.exec(["stat", "-c", "%Y", "--", path], { timeoutMs: 10_000 });
          const seconds = Number(result.stdout.trim());
          return result.exitCode === 0 && Number.isFinite(seconds) ? { modifiedAt: new Date(seconds * 1000) } : null;
        } catch {
          return null;
        }
      },
    };
  }

  async #evidenceCommand(threadId: string, session: Session, args: Record<string, unknown>): Promise<{ text: string } | { error: string }> {
    const command = typeof args.command === "string" ? args.command.trim() : "";
    if (!command) return { error: "command is empty" };
    if (!this.options.outputs) return { error: "this server keeps no command outputs, so run_evidence_command is unavailable" };
    const outcome = await runQueuedCommand(session.executor, command.slice(0, 2_000), {
      queue: this.options.queue,
      signal: session.signal,
      ...(this.options.commandTimeoutMs ? { timeoutMs: this.options.commandTimeoutMs } : {}),
    });
    const kept = await this.options.outputs.store({ threadId, turnId: null, tool: "run_evidence_command", title: command, text: outcome.output.trim() || "(no output)", exitCode: outcome.exitCode });
    const tail = outcome.output.trim().slice(-OUTPUT_TAIL);
    return { text: `${kept.id}: exited ${outcome.exitCode}${outcome.exitCode === 0 ? " (citable)" : " (not citable for a pass)"}\n${tail}` };
  }
}

// -- Briefs ----------------------------------------------------------------------

const EVALUATOR_RULES = [
  "You are the evaluator of a run. Another agent, which you cannot talk to, built the feature below. You did not write it: be skeptical, and judge it by what you run, not by how the code reads. A model grading code it only read rewards tidy code and misses what breaks at runtime.",
  "You are read-only: never edit, create or delete files. Run tests, builds and requests with run_evidence_command (each returns an out_… id and its exit code), and check pages with the browser tools where you have them (screenshots and recordings land under .agent/session/).",
  "Score each criterion 0 (absent) to 5 (fully there) against a threshold of at least 3. Always score at least: functionality (the steps work as written), and no regressions (what worked before still does). Add the contract's criteria where there is one.",
  "End by calling run_feature_verdict. A pass must cite, for every criterion, evidence from this evaluation: out_… ids that exited 0, or screenshots or recordings you took. A fail needs a repro the builder can follow. Then end your turn.",
].join("\n");

function featureEntry(feature: RunFeature): string {
  const { id, title, category, priority, steps, acceptance, requires, attempts } = feature;
  return JSON.stringify({ id, title, category, priority, steps, acceptance, requires, attempts }, null, 2);
}

export function featureBrief(
  run: RunInfo,
  feature: RunFeature,
  context: { diff: string; contract: string | null; smoke: { command: string; cwd: string } | null; ran: (CommandRun & { id: string | null })[] },
): string {
  const ran = context.ran.length
    ? context.ran.map((item) => `- \`${item.command}\` exited ${item.exitCode}${item.id ? ` (${item.id}${item.exitCode === 0 ? ", citable" : ""})` : ""}`).join("\n")
    : "(it names no acceptance command)";
  return [
    EVALUATOR_RULES,
    `The run's goal: ${clip(run.goal.trim(), 4_000)}`,
    quoted("feature", featureEntry(feature)),
    context.contract ? quoted("contract", clip(context.contract, 12_000)) : "There is no contract for this feature.",
    context.smoke ? `The project's smoke test: \`${context.smoke.command}\`${context.smoke.cwd !== "." ? ` in ${context.smoke.cwd}` : ""}. Run it first.` : "The project names no smoke test.",
    `The harness already ran its acceptance commands:\n${ran}`,
    quoted("diff", context.diff),
    feature.acceptance.browser ? "This feature must be checked in a browser: open the project's preview, follow its steps, and take screenshots (or a recording) of what you see." : "",
    `Judge ${feature.id} only.`,
  ].filter(Boolean).join("\n\n");
}

export function endBrief(run: RunInfo, features: RunFeature[], context: { diff: string; smoke: { command: string; cwd: string } | null }): string {
  return [
    EVALUATOR_RULES,
    "This is the end-of-run pass: every feature below passed when it was submitted. Check each again, together, for regressions -- a later feature may have broken an earlier one -- and judge the features that only their commands checked so far.",
    `The run's goal: ${clip(run.goal.trim(), 4_000)}`,
    quoted("features", features.map(featureEntry).join("\n")),
    context.smoke ? `The project's smoke test: \`${context.smoke.command}\`${context.smoke.cwd !== "." ? ` in ${context.smoke.cwd}` : ""}. Run it first.` : "The project names no smoke test.",
    quoted("diff", context.diff),
    `Call run_feature_verdict once for each of: ${features.map((feature) => feature.id).join(", ")}.`,
  ].join("\n\n");
}

export function contractBrief(run: RunInfo, feature: RunFeature, contract: string, smoke: { command: string; cwd: string } | null): string {
  return [
    "You are the evaluator of a run. Before any code is written, the agent building the feature below wrote a contract: what done looks like and how it will be tested. You will judge the feature against it later. Read it, and the code it touches if you need to; change nothing.",
    "Approve it if it is specific and testable -- concrete steps, observable results, commands or browser checks that would fail if the feature were missing or broken -- and covers the feature's steps. Otherwise amend it: write the whole contract as it should be. Keep it short.",
    `The run's goal: ${clip(run.goal.trim(), 4_000)}`,
    quoted("feature", featureEntry(feature)),
    quoted("contract", clip(contract, 12_000)),
    smoke ? `The project's smoke test: \`${smoke.command}\`.` : "",
    'End with exactly one fenced block, and nothing after it:\n```ucch-contract\n{"decision":"approve|amend","contract":"the whole amended contract in Markdown (amend only)","notes":"one or two sentences for the builder"}\n```',
  ].filter(Boolean).join("\n\n");
}

/** What changed since a feature was claimed: the stat, the patch when it fits, and what git does not track yet. */
export async function diffSince(executor: Executor, base: string | null, head: string | null): Promise<string> {
  const range = [base ?? "HEAD", ...(head ? [head] : [])];
  const git = async (args: string[]) => {
    try {
      const result = await executor.exec(["git", ...args], { timeoutMs: 30_000, maxOutputBytes: DIFF_CHARS * 4 });
      return result.exitCode === 0 ? result.stdout : "";
    } catch {
      return "";
    }
  };
  const [stat, patch, untracked] = await Promise.all([
    git(["diff", "--stat", ...range]),
    git(["diff", ...range]),
    git(["ls-files", "--others", "--exclude-standard"]),
  ]);
  const parts = [stat.trim() || "No tracked file changed since the feature was claimed."];
  if (untracked.trim()) parts.push(`Untracked files (read them yourself):\n${clip(untracked.trim(), 4_000)}`);
  if (patch.trim()) parts.push(patch.length > DIFF_CHARS ? "The patch is too large to include: read the files above yourself." : patch.trim());
  return parts.join("\n\n");
}
