import type { DomainEvent } from "@ucch/protocol";
import type { BrowserProvider } from "@ucch/browser/tools";
import type { Complete } from "./completion.js";
import type { DocumentsBackends } from "./documents.js";
import type { Executor } from "./executor.js";
import type { RegistryOptions, ToolPreset } from "./registry.js";
import type { ResearchBackends } from "./research.js";
import type { UploadStaging } from "./uploads.js";

export interface TurnInput {
  instructions?: string;
  projectId: string;
  threadId: string;
  turnId: string;
  apiKey: string;
  model: string;
  effort?: "off" | "low" | "medium" | "high";
  /** The thread's durable log, oldest first. The only source of history. */
  history: readonly DomainEvent[];
  /** From `projects.stack`; shapes the prompt only. */
  stack: string | null;
  preset: ToolPreset;
  registry: RegistryOptions;
  /** The live preview note (`previewNote`): goes last in the prompt, uncached. */
  preview?: string | null;
  /**
   * The registry's tools by name, in place of `preset`'s (`namedToolset`).
   * For an executor that is not a project's workspace.
   */
  toolset?: readonly string[];
  /**
   * The whole system prompt, in place of the harness rules and the project's
   * context, which `buildPrompt` would read through the executor. For a
   * turn that is not working in a project.
   */
  systemPrompt?: string;
  /**
   * The model's window, from the catalogue. Null or absent means the
   * catalogue does not publish one, and context management then does
   * nothing rather than guessing a ceiling.
   */
  contextLength?: number | null;
  /**
   * Whether this model accepts pictures.
   *
   * False leaves every attached image described in the message text but not
   * shown: the manifest and `attach_upload` still work, so the turn happens
   * rather than being refused by a provider that was sent a part it does not
   * take. Defaults to false, because assuming vision and being wrong costs
   * the whole turn.
   */
  supportsImages?: boolean;
  /**
   * For a model that cannot see: a picture in words, by a model that can
   * (`describe-image.ts`), or null when it could not be described. Each
   * attached image is then given to the model as that text instead.
   */
  describeImage?: (uploadId: string, signal?: AbortSignal) => Promise<string | null>;
  /**
   * The model that summarises -- for compaction, and for `web_search`.
   * Neither is the work, and neither should be billed as if it were.
   * Falls back to the turn's own model when unset.
   */
  searchModel?: string;
  maxIterations: number;
  /** The waits before a model request that failed for a moment is sent again; `REQUEST_RETRY_MS` when absent. */
  requestRetryMs?: readonly number[];
  executor: Executor;
  complete: Complete;
  signal: AbortSignal;
  /** Awaited before each step: resolves at once unless the resource governor froze the turn (plan6 §3). */
  pauseGate?: () => Promise<void>;
  /**
   * Steering messages a person typed while the turn runs, taken (and so
   * delivered) when read: before each model call, and once more when the
   * model would otherwise end the turn, so a late one still gets an answer.
   */
  drainSteers?: () => string[] | Promise<string[]>;
  /** Check the completed work before accepting a final answer. */
  beforeDone?: () => Promise<string | null>;
  /** One diagnostics pass per batch of successful edits. */
  diagnose?: (paths: string[]) => Promise<string>;
  /** Staged attachments, for `attach_upload`. Omitted where there are none. */
  uploads?: UploadStaging;
  /**
   * The shared browser, bound to this agent's session. Offered as tools
   * only when `registry.browser` is also set.
   */
  browser?: BrowserProvider;
  /**
   * `research` runs the research pipeline: its prompt addendum, and the
   * `research` preset's tools with `research` below behind them. The
   * caller sets both, since the preset is a separate field; a research mode
   * with the standard preset would be a prompt describing tools it lacks.
   */
  mode?: "research" | "documentation";
  /** The pipeline's backends. Required for a research turn, unused otherwise. */
  research?: ResearchBackends;
  /**
   * The document toolchain. Required for a documentation turn -- which runs
   * on the `documentation` preset -- and unused otherwise.
   */
  documents?: DocumentsBackends;
  /**
   * False leaves the turn open: no `agent.turn_completed` is appended, and
   * the outcome is returned for the caller to fold into whatever closes the
   * turn. For a phase inside a larger turn -- the research a CLI provider's
   * turn runs first -- where a completion here would move the thread to
   * idle with the real work still to come. Defaults to true.
   */
  conclude?: boolean;
  /**
   * Asked before any tool that is not a read runs; the harness decides
   * whether a person has to answer, and waits for them if so. A deny comes
   * back to the model as the tool's error. Absent means nothing is asked.
   */
  approve?(request: ApprovalRequest): Promise<ApprovalDecision>;
  /** Durable events, appended in one transaction per call. */
  append(events: readonly DomainEvent[]): Promise<void>;
  /** Transient deltas. Not awaited, and never stored. */
  publish(event: DomainEvent): void;
  /**
   * Something the operator should see that is not the person's problem.
   * Optional: a harness with nowhere to log simply does not pass one.
   */
  onDiagnostic?(message: string): void;
}

export interface ApprovalRequest {
  toolUseId: string;
  toolName: string;
  permission: "write" | "exec";
  /** The arguments as the tool will receive them. */
  input: unknown;
}

export interface ApprovalDecision {
  behavior: "allow" | "deny";
  /** Handed to the model on a deny. */
  message?: string;
}
