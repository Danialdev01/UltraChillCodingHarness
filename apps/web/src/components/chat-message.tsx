"use client";

/**
 * One message of an agent chat, as the session chat draws it: a prompt with
 * its files and the arrows between prompts, or an answer with its work folded
 * away, its widgets and generations on the page, and the footer under it.
 *
 * Only `message` is required. The rest belongs to a project session (its
 * uploads, ratings, prompt rail, view mode); a chat without them renders
 * `<Message message={m} />` and gets plain labels where the project would
 * have links.
 */

import { createContext, memo, useContext, useEffect, useState, type ReactNode, type Ref } from "react";
import {
  AlertCircleIcon,
  ArrowRightLeftIcon,
  BotIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CopyIcon,
  DownloadIcon,
  EraserIcon,
  FileTextIcon,
  Loader2Icon,
  PaletteIcon,
  PaperclipIcon,
  RepeatIcon,
  SquareIcon,
  TelescopeIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
  TruckIcon,
} from "lucide-react";
import type { MessageMode } from "@ucch/protocol";
import { isShowWidgetTool, splitEnvRefs } from "@ucch/protocol/plain";
import { AttachmentThumb, thumbKindOf } from "@/components/attachment-thumb";
import type { PreviewableAttachment } from "@/components/attachment-preview";
import { ToolMedia } from "@/components/chat-image";
import { SteerNote, SupervisorNote, TranscriptTurn } from "@/components/chat-transcript";
import { CouncilCard } from "@/components/council-card";
import { GenerationCard } from "@/components/generation-card";
import { Markdown, StreamingMarkdown } from "@/components/markdown";
import { PeerReviewCard, type ReviewModelChoice } from "@/components/peer-review-card";
import { EnvRefChip } from "@/components/env/env-ref";
import { PullRefText } from "@/components/pull-ref";
import { AgentSessionMessage, SubagentCard, SubagentGroup } from "@/components/subagent-card";
import { ToolWidget } from "@/components/widget-frame";
import { formatBytes } from "@/lib/attachments";
import { browserMediaOf } from "@/lib/browser-media";
import type { Rating } from "@/lib/chat-feedback";
import {
  describeCompaction,
  describeGate,
  describeSent,
  describeStop,
  describeTiming,
  formatCookTime,
  formatDuration,
  isSubagentCall,
  splitThinking,
  summariseInput,
  type ChatMessage,
  type CompactionPart,
  type HarnessSwitch,
  type SteerPart,
  type SupervisorPart,
  type ToolPart,
} from "@/lib/chat-messages";
import type { ChatViewMode } from "@/lib/chat-view-mode";
import { copyText } from "@/lib/clipboard";
import { thoughtTail } from "@/lib/turn-status";
import { generationKind } from "@/lib/generation";
import { bareModelId } from "@/lib/model-keys";
import { sessionModelLabel } from "@/lib/harnesses";
import { billingLabel } from "@/lib/providers-api";
import { toolAnchor } from "@/lib/subagent-lineage";
import type { PromptNeighbours } from "@/lib/thread-position";
import { uploadContentUrl } from "@/lib/uploads-api";

const noJump = () => {};

/**
 * What a Reviewer or Council card needs beyond its message: the thread it
 * dispatches to, and the models "Review with…" offers (every signed-in
 * harness's list, not just the composer's). A context, so the memoised
 * rows do not re-render when it is the same.
 */
export const DeliberationHost = createContext<{ threadId: string | null; models: readonly ReviewModelChoice[] }>({ threadId: null, models: [] });

/**
 * One message. Memoised: while an answer streams only its own message is a
 * new object (`overlayLive`), so every other one is skipped.
 */
export const Message = memo(function Message({
  ref = null,
  anchor,
  message,
  hash,
  onPreview,
  rating = null,
  onRate,
  neighbours,
  onJump = noJump,
  viewMode = "default",
  outstanding = null,
}: {
  ref?: Ref<HTMLDivElement>;
  /** On a prompt: the rail's anchor for its turn. */
  anchor?: string;
  message: ChatMessage;
  /** The project the attachments were staged in. Without it (or `onPreview`), a sent file is a plain label. */
  hash?: string;
  onPreview?: (file: PreviewableAttachment) => void;
  rating?: Rating | null;
  /** Without it, the answer's footer has no thumbs. */
  onRate?: (turnId: string, rating: Rating | null) => void;
  /** The prompts before and after this one; only set on a user message. */
  neighbours?: PromptNeighbours;
  onJump?: (index: number) => void;
  /** "transcript": every step inline, CLI-style (Settings → Preferences). */
  viewMode?: ChatViewMode;
  /** On the newest answer: what the session still has out, so it does not read as done. */
  outstanding?: string | null;
}) {
  if (message.deliberation) return <div ref={ref}><DeliberationRow state={message.deliberation} /></div>;
  if (message.fromReviewer) return <div ref={ref}><ReviewerMessage message={message} /></div>;
  if (message.switched) return <HarnessSwitchRow ref={ref} change={message.switched} />;
  if (message.moved) return <SessionMovedRow ref={ref} moved={message.moved} />;
  if (message.arrived) return <SessionArrivedRow ref={ref} arrived={message.arrived} />;
  if (message.cleared) return <ContextClearedRow ref={ref} />;
  if (message.runNote) return <RunNoteRow ref={ref} note={message.runNote} />;
  if (message.agentMessage) return <div ref={ref}><AgentSessionMessage message={message} /></div>;
  if (message.role === "user") {
    const sent = describeSent(message.startedAt);
    // A sent file can be opened and saved only where there is a project to
    // fetch it from and somewhere to preview it.
    const openable = (file: { uploadId: string | null }): file is { uploadId: string } =>
      file.uploadId !== null && hash !== undefined && onPreview !== undefined;
    // Clear of the top of the scroll box when jumped to, so the bubble does
    // not land flush against the edge.
    return (
      <div ref={ref} data-turn-id={anchor} className="flex scroll-mt-3 flex-col items-end gap-1.5">
        {/* Which kind of turn was asked for. Only the one that is not the
            default is labelled: a label on every message says nothing. */}
        {message.mode &&
          (() => {
            const ModeIcon = MODE_ICON[message.mode];
            return (
              <span className="text-muted-foreground flex items-center gap-1 text-[0.7rem] tracking-wide uppercase">
                <ModeIcon className="size-3" />
                {MODE_LABEL[message.mode]}
              </span>
            );
          })()}
        {/* What a handoff started the thread with: the work so far, which
            the agent reads first. Folded, as it is long and the reader wrote
            none of it. */}
        {message.brief && (
          <details
            className="group/brief bg-muted/50 text-foreground max-w-[92%] rounded-lg border px-3 py-2 text-sm @md:max-w-[85%]"
            data-testid="handoff-brief"
          >
            <summary className="text-muted-foreground flex cursor-pointer list-none items-center gap-1.5 text-xs select-none">
              <ChevronRightIcon className="size-3.5 shrink-0 transition-transform group-open/brief:rotate-90" />
              Handoff brief
            </summary>
            <div className="mt-2">
              <Markdown>{message.brief}</Markdown>
            </div>
          </details>
        )}
        {/* A subagent's task: the prompt it was started with, which nobody
            here typed, labelled as such. The server's preamble stays out. */}
        {message.subagentTask && (
          <span className="text-muted-foreground flex items-center gap-1 text-[0.7rem] tracking-wide uppercase">
            <BotIcon className="size-3" />
            Prompt from the parent agent
          </span>
        )}
        {message.text &&
          (message.subagentTask ? (
            <div
              className="bg-ucch-active-bg light:bg-bubble-user light:border-border light:border text-foreground max-w-[92%] rounded-lg px-3 py-2 text-sm wrap-anywhere @md:max-w-[85%]"
              data-testid="subagent-task"
            >
              <Markdown>{message.text}</Markdown>
            </div>
          ) : (
            <p className="bg-ucch-active-bg text-foreground max-w-[92%] rounded-lg px-3 py-2 text-sm wrap-anywhere whitespace-pre-wrap @md:max-w-[85%]">
              {splitEnvRefs(message.text).map((part, i) =>
                "name" in part ? <EnvRefChip key={i} name={part.name} /> : <PullRefText key={i} text={part.text} />,
              )}
            </p>
          ))}

        {/* One tag per file, under the message it came with. What the model
            was told -- ids, staging, any inlined contents -- stays in the
            log and out of the reader's way.
            
            A tag with an upload behind it is two controls: the name opens the
            file, and the arrow saves it. A failed upload is neither -- there
            are no bytes to offer -- so it stays a label. */}
        {message.attachments?.some((file) => openable(file) && thumbKindOf(file.name)) && (
          <div className="flex max-w-[92%] flex-wrap justify-end gap-1.5 @md:max-w-[85%]">
            {message.attachments
              .filter((file) => openable(file) && thumbKindOf(file.name))
              .map((file, i) => (
                <AttachmentThumb
                  key={`${file.name}-${i}`}
                  hash={hash!}
                  name={file.name}
                  uploadId={file.uploadId}
                  size="sm"
                  onOpen={() => onPreview!(file)}
                />
              ))}
          </div>
        )}
        {message.attachments?.some((file) => !(openable(file) && thumbKindOf(file.name))) && (
          <div className="flex max-w-[92%] flex-wrap justify-end gap-1.5 @md:max-w-[85%]">
            {message.attachments.filter((file) => !(openable(file) && thumbKindOf(file.name))).map((file, i) => (
              <span
                key={`${file.name}-${i}`}
                title={`${file.type || "file"} · ${formatBytes(file.size)}${
                  file.uploadId ? "" : " · upload failed"
                }`}
                className={`flex max-w-48 items-center rounded-md text-xs @md:max-w-64 ${
                  openable(file)
                    ? "bg-muted text-muted-foreground"
                    : file.uploadId
                      ? "bg-muted text-muted-foreground px-2 py-1 gap-1.5"
                      : "border-destructive/40 text-destructive border px-2 py-1 gap-1.5"
                }`}
              >
                {openable(file) ? (
                  <>
                    <button
                      type="button"
                      onClick={() => onPreview!(file)}
                      title={`Open ${file.name}`}
                      className="hover:text-foreground flex min-w-0 items-center gap-1.5 rounded-l-md py-1 pr-1 pl-2"
                    >
                      <PaperclipIcon className="size-3 shrink-0" />
                      <span className="truncate">{file.name}</span>
                      <span className="text-muted-foreground shrink-0">{formatBytes(file.size)}</span>
                    </button>
                    <a
                      href={uploadContentUrl(hash!, file.uploadId, { download: true })}
                      download={file.name}
                      title={`Download ${file.name}`}
                      className="hover:text-foreground shrink-0 rounded-r-md py-1 pr-1.5 pl-1"
                    >
                      <DownloadIcon className="size-3" />
                      <span className="sr-only">Download {file.name}</span>
                    </a>
                  </>
                ) : (
                  <>
                    <PaperclipIcon className="size-3 shrink-0" />
                    <span className="truncate">{file.name}</span>
                    <span className="text-muted-foreground shrink-0">{formatBytes(file.size)}</span>
                  </>
                )}
              </span>
            ))}
          </div>
        )}

        {/* Under every prompt: copy the text as typed, without the
            attachment manifest the model was shown. Right-aligned with the
            bubble it belongs to. */}
        <div className="text-muted-foreground flex items-center gap-1 text-xs">
          {message.text && <CopyButton text={message.text} label="Copy message" />}
          {sent && (
            <span className="tabular-nums" title="When this was sent">
              {sent}
            </span>
          )}
          {/* Up to the previous prompt, down to the next. Muted, so they
              read as a rail beside the conversation rather than part of it;
              disabled rather than hidden at the ends so they stay put. */}
          {neighbours && (
            <span className="text-muted-foreground hover:text-foreground focus-within:text-foreground ml-1 flex items-center">
              <JumpButton
                target={neighbours.previous}
                label="Previous prompt"
                onJump={onJump}
              >
                <ChevronUpIcon className="size-3.5" />
              </JumpButton>
              <JumpButton target={neighbours.next} label="Next prompt" onJump={onJump}>
                <ChevronDownIcon className="size-3.5" />
              </JumpButton>
            </span>
          )}
        </div>
      </div>
    );
  }

  const stop = describeStop(message.stopReason);

  // Everything the model did on the way to the answer -- native reasoning,
  // inline <think> blocks, tool calls -- goes into one dropdown, in the order
  // it happened; only the answer prose stays on the page. The reader asked
  // a question, not for a transcript of the work; the work is a click away.
  const work: WorkItem[] = [];
  const answers: { key: string; text: string; streaming: boolean }[] = [];
  // The prose and, between it, where the context was compacted.
  const flow: (
    | { kind: "answer"; key: string; text: string; streaming: boolean }
    | { kind: "compaction"; key: string; part: CompactionPart }
    | { kind: "widget"; key: string; call: ToolPart }
    | { kind: "generation"; key: string; call: ToolPart }
    | { kind: "steer"; key: string; part: SteerPart }
    | { kind: "supervisor"; key: string; part: SupervisorPart }
  )[] = [];
  // Subagents are drawn on the page, not folded into the work: they are
  // the turn's delegated work, and a reader wants to see who is on what
  // without opening anything.
  const delegated: ToolPart[] = [];
  message.parts.forEach((part, i) => {
    if (part.kind === "tool") {
      // A widget is part of the answer, not the work behind it: on the page,
      // where the agent put it.
      if (isShowWidgetTool(part.name)) flow.push({ kind: "widget", key: part.id, call: part });
      // So is a picture or document being made: the person asked for it,
      // and watches it arrive where it will land.
      else if (generationKind(part.name)) flow.push({ kind: "generation", key: part.id, call: part });
      else if (isSubagentCall(part.name) || part.subagents) delegated.push(part);
      else work.push({ kind: "tool", key: part.id, call: part });
      return;
    }
    if (part.kind === "thinking") {
      if (part.text.trim()) work.push({ kind: "think", key: `thinking-${i}`, text: part.text });
      return;
    }
    if (part.kind === "compaction") {
      flow.push({ kind: "compaction", key: `compaction-${i}`, part });
      return;
    }
    if (part.kind === "steer") {
      flow.push({ kind: "steer", key: part.messageId, part });
      return;
    }
    if (part.kind === "supervisor") {
      flow.push({ kind: "supervisor", key: `supervisor-${i}`, part });
      return;
    }
    splitThinking(part.text).forEach((segment, j) => {
      const key = `${i}-${j}`;
      if (segment.kind === "think") work.push({ kind: "think", key, text: segment.text });
      else {
        const answer = { key, text: segment.text, streaming: part.streaming };
        answers.push(answer);
        flow.push({ kind: "answer", ...answer });
      }
    });
  });

  // The caret belongs on the last thing on screen, wherever the turn happens
  // to be: after the prose while it writes, in the dropdown while it thinks
  // or a tool runs.
  const lastIsAnswer =
    message.parts.at(-1)?.kind === "text" && answers.length > 0 && answers.at(-1)!.streaming;
  const working = message.streaming && !lastIsAnswer && (work.length > 0 || delegated.length > 0);

  const transcript = viewMode === "transcript";

  return (
    <div ref={ref} className="flex flex-col gap-2">
      {transcript && (
        <TranscriptTurn
          message={message}
          renderCompaction={(part, key) => <CompactionDivider key={key} part={part} />}
          caret={
            <p className="text-sm">
              <Caret />
            </p>
          }
        />
      )}
      {!transcript && work.length > 0 && (
        <WorkDropdown items={work} working={working} message={message} live={message.streaming && flow.length === 0} />
      )}
      {!transcript && delegated.length > 0 && <SubagentGroup calls={delegated} harness={message.provider} />}

      {!transcript && flow.map((item) => {
        if (item.kind === "compaction") return <CompactionDivider key={item.key} part={item.part} />;
        if (item.kind === "steer") return <SteerNote key={item.key} part={item.part} turnOpen={message.streaming} />;
        if (item.kind === "supervisor") return <SupervisorNote key={item.key} part={item.part} />;
        if (item.kind === "widget") return <ToolWidget key={item.key} name={item.call.name} input={item.call.input} />;
        if (item.kind === "generation") return <GenerationCard key={item.key} call={item.call} turnOpen={message.streaming} />;
        const answer = item;
        const caret = message.streaming && lastIsAnswer && answer.key === answers.at(-1)?.key;
        // Rendered as Markdown, which is what the model writes whether or
        // not anything draws it: the alternative is the reader picking
        // headings and tables out of their own syntax. The prose still being
        // written parses only its unfinished tail on each update.
        return caret ? (
          <StreamingMarkdown key={answer.key} className="streaming-caret">
            {answer.text}
          </StreamingMarkdown>
        ) : (
          <Markdown key={answer.key}>{answer.text}</Markdown>
        );
      })}

      {/* A turn that has produced nothing yet still shows it is alive. */}
      {!transcript && message.streaming && work.length === 0 && delegated.length === 0 && flow.length === 0 && (
        <p className="text-sm">
          <Caret />
        </p>
      )}

      {stop && (
        // Neither of these is a failure, so neither is dressed as one: a
        // muted note, not the red border a `turn_failed` gets.
        <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
          <SquareIcon className="size-3" />
          {stop}
        </p>
      )}

      {message.error && (
        <p className="border-destructive/40 text-destructive flex items-start gap-2 rounded-lg border px-3 py-2 text-sm">
          <AlertCircleIcon className="mt-0.5 size-4 shrink-0" />
          <span>{message.error}</span>
        </p>
      )}

      {!message.streaming && message.gate && <TurnChecksChip gate={message.gate} />}
      {!message.streaming && message.checksAfter && (
        <p className="text-muted-foreground flex w-fit items-center gap-1.5 rounded-md border px-2 py-1 text-xs" role="status" data-testid="turn-checks-after">
          {message.checksAfter === "running" ? (
            <>
              <Loader2Icon className="size-3.5 shrink-0 animate-spin" aria-hidden />
              Checking changes…
            </>
          ) : (
            "Checks stopped"
          )}
        </p>
      )}
      {!message.streaming && message.checksUnfinished && (
        <p className="text-muted-foreground flex w-fit items-center gap-1.5 rounded-md border px-2 py-1 text-xs" data-testid="turn-checks-unfinished">
          <AlertCircleIcon className="size-3.5 shrink-0" />
          Checks not finished: {message.checksUnfinished.join(", ")}
        </p>
      )}

      {/* Under every finished answer: how long it took, and what the reader
          made of it. Not while the turn is still running -- a rating on an
          unfinished answer would be a rating of the wrong thing. */}
      {!message.streaming && message.turnId && (
        <MessageFooter
          turnId={message.turnId}
          timing={describeTiming(message, undefined, outstanding)}
          billing={message.provider ? billingLabel(message.provider) : null}
          summary={turnSummary(message, delegated)}
          rating={rating}
          onRate={onRate}
          answer={answers.map((answer) => answer.text.trim()).filter(Boolean).join("\n\n")}
        />
      )}
    </div>
  );
});

/** "Sonnet 5.6 - 2 Sub agents Used", or the model alone when there were none; the harness's name when the turn recorded no model. */
function turnSummary(message: ChatMessage, delegated: readonly ToolPart[]): string | null {
  if (!message.provider && !message.model) return null;
  const model = sessionModelLabel(message.provider, message.model).replace(/^Default · /, "");
  // Counted as `SubagentGroup` counts them, so the two numbers agree.
  const count = delegated.reduce((sum, call) => sum + (call.subagents?.length || 1), 0);
  if (count === 0) return model;
  return `${model} - ${count} Sub ${count === 1 ? "agent" : "agents"} Used`;
}

/**
 * What the done gate found (plan13 Phase B): a quiet line when the checks
 * passed, and the report behind a disclosure when they still fail.
 */
function TurnChecksChip({ gate }: { gate: NonNullable<ChatMessage["gate"]> }) {
  const label = describeGate(gate);
  if (gate.passed || !gate.report) {
    return (
      <p
        className={`flex w-fit items-center gap-1.5 rounded-md border px-2 py-1 text-xs ${
          gate.passed ? "text-muted-foreground" : "border-destructive/40 text-destructive"
        }`}
        data-testid="turn-checks"
      >
        {gate.passed ? <CheckIcon className="text-ucch-active size-3.5 shrink-0" /> : <AlertCircleIcon className="size-3.5 shrink-0" />}
        {label}
      </p>
    );
  }
  return (
    <details
      className="group/checks border-destructive/40 w-fit max-w-full rounded-md border text-xs open:w-full"
      data-testid="turn-checks"
    >
      <summary className="text-destructive flex min-h-7 cursor-pointer list-none items-center gap-1.5 px-2 py-1 select-none">
        <AlertCircleIcon className="size-3.5 shrink-0" />
        {label}
        <ChevronRightIcon className="size-3.5 shrink-0 transition-transform group-open/checks:rotate-90" />
      </summary>
      <pre className="text-foreground max-h-80 overflow-auto border-t px-3 py-2 font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap">
        {gate.report}
      </pre>
    </details>
  );
}

/**
 * Where the session moved to another harness: a rule saying from what to
 * what, and the brief the new harness started from a click away.
 */
function DeliberationRow({ state }: { state: NonNullable<ChatMessage["deliberation"]> }) {
  const host = useContext(DeliberationHost);
  if (!host.threadId) return null;
  return state.kind === "peer_review" ? (
    <PeerReviewCard state={state} threadId={host.threadId} models={host.models} />
  ) : (
    <CouncilCard state={state} threadId={host.threadId} />
  );
}

/** The findings the Reviewer sent back to the agent: who sent them, and what. */
function ReviewerMessage({ message }: { message: ChatMessage }) {
  const from = message.fromReviewer!;
  return (
    <div className="flex flex-col items-end gap-1.5" data-testid="reviewer-message">
      <span className="text-muted-foreground flex items-center gap-1 text-[0.7rem] tracking-wide uppercase">
        <BotIcon className="size-3" />
        From Reviewer{from.model ? ` (${bareModelId(from.model)})` : ""}
      </span>
      <details className="group/fix bg-muted/50 text-foreground max-w-[92%] rounded-lg border px-3 py-2 text-sm @md:max-w-[85%]">
        <summary className="text-muted-foreground flex cursor-pointer list-none items-center gap-1.5 text-xs select-none">
          <ChevronRightIcon className="size-3.5 shrink-0 transition-transform group-open/fix:rotate-90" />
          Findings to fix
        </summary>
        <div className="mt-2">
          <Markdown>{message.text}</Markdown>
        </div>
      </details>
    </div>
  );
}

function HarnessSwitchRow({ ref, change }: { ref: Ref<HTMLDivElement>; change: HarnessSwitch }) {
  const name = (id: string) => HARNESS_NAMES[id] ?? id;
  const move = change.context
    ? "Handed over to a brief of the work so far"
    : change.from === change.to
      ? `Moved to another ${name(change.to)} account`
      : `Switched from ${name(change.from)} to ${name(change.to)}`;
  const label = `${change.limit ? "Usage limit reached. " : ""}${move}${change.model ? ` · ${change.model}` : ""}${
    change.checkpointSha ? ` · checkpoint ${change.checkpointSha.slice(0, 7)}` : ""
  }`;
  return (
    <div ref={ref}>
      <details className="group/switch text-muted-foreground text-xs" data-testid="harness-switched">
        <summary className="flex cursor-pointer list-none items-center gap-2 py-1 select-none [&::-webkit-details-marker]:hidden">
          <span className="bg-border h-px flex-1" />
          <ArrowRightLeftIcon className="size-3.5 shrink-0" />
          <span>{label}</span>
          <ChevronRightIcon className="size-3.5 shrink-0 transition-transform group-open/switch:rotate-90" />
          <span className="bg-border h-px flex-1" />
        </summary>
        <p className="mt-1 rounded-md border px-3 py-2 whitespace-pre-wrap">{change.brief.trim()}</p>
      </details>
      {change.briefNote && (
        <p className="text-warning mt-0.5 text-center text-xs" data-testid="brief-note">
          {change.briefNote}
        </p>
      )}
    </div>
  );
}

/**
 * A built-in subagent's steps on its page, drawn as the chat's transcript
 * view draws a turn: its thinking, its prose, and each call with its result.
 */
export function renderSubagentWork(message: ChatMessage) {
  return (
    <TranscriptTurn
      message={message}
      renderCompaction={(part, key) => <CompactionDivider key={key} part={part} />}
      caret={
        <p className="text-sm">
          <Caret />
        </p>
      }
    />
  );
}

/** Where the context was cleared: the agent sees nothing above this rule. */
function ContextClearedRow({ ref }: { ref: Ref<HTMLDivElement> }) {
  return (
    <div ref={ref} className="text-muted-foreground flex items-center gap-2 py-1 text-xs" data-testid="context-cleared">
      <span className="bg-border h-px flex-1" />
      <EraserIcon className="size-3.5 shrink-0" />
      <span>Context cleared</span>
      <span className="bg-border h-px flex-1" />
    </div>
  );
}

/** Where the session's work goes on somewhere else. */
function SessionMovedRow({ ref, moved }: { ref: Ref<HTMLDivElement>; moved: { from: string; to: string; transcript: boolean } }) {
  return (
    <div ref={ref} className="text-muted-foreground flex items-center gap-2 py-1 text-xs" data-testid="session-moved">
      <span className="bg-border h-px flex-1" />
      <TruckIcon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">
        Moved from {moved.from} to {moved.to}
        {moved.transcript ? "" : ". The agent goes on from a summary of this conversation"}
      </span>
      <span className="bg-border h-px flex-1" />
    </div>
  );
}

/** Under the messages that came along: from here on they are this copy's own. */
function SessionArrivedRow({ ref, arrived }: { ref: Ref<HTMLDivElement>; arrived: { from: string; copy: boolean } }) {
  return (
    <div ref={ref} className="text-muted-foreground flex items-center gap-2 py-1 text-xs" data-testid="session-arrived">
      <span className="bg-border h-px flex-1" />
      <TruckIcon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">
        {arrived.copy ? `Copied from “${arrived.from}”` : `Moved here from ${arrived.from}`}. The agent goes on from a summary of this conversation
      </span>
      <span className="bg-border h-px flex-1" />
    </div>
  );
}

/** A run's step, where it happened: a session ended, the run waits, the list was approved. */
function RunNoteRow({ ref, note }: { ref: Ref<HTMLDivElement>; note: string }) {
  return (
    <div ref={ref} className="text-muted-foreground flex items-center gap-2 py-1 text-xs" data-testid="run-note">
      <span className="bg-border h-px flex-1" />
      <RepeatIcon className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">{note}</span>
      <span className="bg-border h-px flex-1" />
    </div>
  );
}

/** Harnesses by provider id, as the transcript names them. */
const HARNESS_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  omp: "Default",
  native: "Default",
};

/**
 * Where the context was compacted: a rule with what happened on it, and the
 * summary the model reads from here on a click away.
 */
export function CompactionDivider({ part }: { part: CompactionPart }) {
  return (
    <details className="group/compaction text-muted-foreground text-xs" data-testid="compaction-divider">
      <summary className="flex cursor-pointer list-none items-center gap-2 py-1 select-none [&::-webkit-details-marker]:hidden">
        <span className="bg-border h-px flex-1" />
        <ChevronRightIcon className="size-3.5 shrink-0 transition-transform group-open/compaction:rotate-90" />
        <span className="tabular-nums">{describeCompaction(part)}</span>
        <span className="bg-border h-px flex-1" />
      </summary>
      <p className="mt-1 rounded-md border px-3 py-2 whitespace-pre-wrap">{part.summary.trim()}</p>
    </details>
  );
}

type WorkItem =
  | { kind: "think"; key: string; text: string }
  | { kind: "tool"; key: string; call: ToolPart };

/**
 * The model's thinking and tool calls, folded into one line.
 *
 * Closed by default, and it stays wherever the reader put it while the turn
 * streams: the element holds its own open state, and the items are keyed, so
 * new ones appending underneath do not reset it. The line itself says what
 * is inside -- how many thoughts, how many calls -- and, while the turn is
 * still working, that it is.
 *
 * Until the reply's first word (`live`) the end of the newest thought shows
 * under that line as it is thought, so the wait has something to read.
 */
function WorkDropdown({
  items,
  working,
  message,
  live,
}: {
  items: WorkItem[];
  working: boolean;
  message: ChatMessage;
  live: boolean;
}) {
  const newest = items.at(-1);
  const thought = live && newest?.kind === "think" ? thoughtTail(newest.text) : "";
  const thoughts = items.filter((i) => i.kind === "think").length;
  const calls = items.filter((i) => i.kind === "tool").length;
  const failed = items.some((i) => i.kind === "tool" && i.call.isError);
  const what = [
    thoughts ? `${thoughts} ${thoughts === 1 ? "thought" : "thoughts"}` : "",
    calls ? `${calls} ${calls === 1 ? "tool call" : "tool calls"}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const elapsed =
    !working && message.startedAt !== null && message.completedAt !== null
      ? formatCookTime(message.completedAt - message.startedAt)
      : null;

  return (
    // Named groups: this element and each ToolRow inside it are both
    // <details>, and an unnamed `group-open` on the rows would turn every
    // row's chevron the moment this one opened.
    <details className="group/work text-muted-foreground bg-card/40 rounded-lg border text-xs">
      <summary className="flex flex-wrap cursor-pointer list-none items-center gap-2 px-3 py-2 select-none [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon className="size-3.5 shrink-0 transition-transform group-open/work:rotate-90" />
        {working ? (
          <Loader2Icon className="size-3.5 shrink-0 animate-spin" />
        ) : (
          <BrainIcon className="size-3.5 shrink-0" />
        )}
        <span className="text-foreground font-medium">{working ? "Working" : "Thought"}</span>
        <span className="min-w-0 flex-1 truncate">{what}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {failed && <span className="text-destructive">a call failed</span>}
          {elapsed && <span className="tabular-nums">{elapsed}</span>}
        </span>
        {thought && (
          // Anchored to its end, so new words push the old ones up and out.
          // Hidden from screen readers, which the line above already tells.
          <span
            className="flex max-h-12 basis-full flex-col justify-end overflow-hidden pl-5.5 leading-4 whitespace-pre-wrap italic group-open/work:hidden"
            data-testid="live-thought"
            aria-hidden
          >
            <span className="wrap-anywhere">{thought}</span>
          </span>
        )}
      </summary>

      <div className="flex flex-col gap-2 border-t px-3 py-2">
        {items.map((item) =>
          item.kind === "think" ? (
            <p key={item.key} className="whitespace-pre-wrap">
              {item.text.trim()}
            </p>
          ) : (
            <ToolRow key={item.key} call={item.call} />
          ),
        )}
        {working && (
          <p className="text-sm">
            <Caret />
          </p>
        )}
      </div>
    </details>
  );
}

/** One of the two arrows under a prompt. Disabled at the ends of the thread. */
function JumpButton({
  target,
  label,
  onJump,
  children,
}: {
  target: number | null;
  label: string;
  onJump: (index: number) => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={() => target !== null && onJump(target)}
      disabled={target === null}
      title={label}
      // `relative` for the label below: `sr-only` positions it absolutely,
      // and without a positioned ancestor inside the scroller it lands
      // against the panel instead, stretching the page past the composer.
      className="hover:text-foreground relative rounded-sm p-0.5 disabled:cursor-default disabled:opacity-40"
    >
      {children}
      <span className="sr-only">{label}</span>
    </button>
  );
}

/**
 * One small copy control, with a tick for a moment after it worked. Used
 * under a prompt for the text as typed, and under an answer for its prose.
 */
function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => {
        void copyText(text).then((ok) => ok && setCopied(true));
      }}
      className="text-muted-foreground hover:text-foreground flex size-7 items-center justify-center rounded-md transition-colors"
    >
      {copied ? (
        <CheckIcon className="text-ucch-active size-3.5" />
      ) : (
        <CopyIcon className="size-3.5" />
      )}
    </button>
  );
}

/**
 * The line under an answer: thumbs, a copy of that answer, and when it was
 * cooked.
 *
 * A thumb pressed again lets go of the rating -- a reaction should be as
 * easy to take back as to give. Copy takes this answer's prose only: not the
 * prompt, not earlier turns, not the thinking or tool calls behind it.
 */
function MessageFooter({
  turnId,
  timing,
  billing,
  summary,
  rating,
  onRate,
  answer,
}: {
  turnId: string;
  timing: string | null;
  /** What the turn was billed to; shown on hover over the summary. */
  billing: string | null;
  /** The main model and how many subagents it used. */
  summary: string | null;
  rating: Rating | null;
  onRate?: (turnId: string, rating: Rating | null) => void;
  /** The answer's prose, as the model wrote it. */
  answer: string;
}) {

  const thumb = (value: Rating, Icon: typeof ThumbsUpIcon, label: string) => (
    <button
      type="button"
      aria-label={label}
      aria-pressed={rating === value}
      title={label}
      onClick={() => onRate?.(turnId, rating === value ? null : value)}
      className={`hover:text-foreground flex size-7 items-center justify-center rounded-md transition-colors ${
        rating === value ? "text-foreground bg-muted" : ""
      }`}
    >
      <Icon className="size-3.5" />
    </button>
  );

  return (
    <div className="text-muted-foreground flex flex-wrap items-center gap-1 text-xs">
      {onRate && thumb("up", ThumbsUpIcon, "Good answer")}
      {onRate && thumb("down", ThumbsDownIcon, "Bad answer")}
      {answer && <CopyButton text={answer} label="Copy answer" />}
      {timing && <span className="ml-1 tabular-nums">{timing}</span>}
      {summary && (
        <span className="ml-1" title={billing ? `Billed to: ${billing}` : undefined}>
          · {summary}
        </span>
      )}
    </div>
  );
}

/**
 * One tool call, collapsed to a line and expandable to its input and result
 * -- §6.7's "expandable row with input and result".
 *
 * A `<details>` rather than controlled state: there is one of these per call
 * and a turn can make dozens, and the element already does open, closed, and
 * keyboard exactly right. Collapsed by default -- the calls are how the
 * answer was reached, not the answer.
 */
function ToolRow({ call }: { call: ToolPart }) {
  // A call that spawned subagents draws as their card (solution §6.3).
  if (isSubagentCall(call.name) || call.subagents) return <SubagentCard call={call} />;
  const running = call.result === null && !call.unfinished;
  const duration = formatDuration(call.durationMs);
  const summary = summariseInput(call.input);
  const media = browserMediaOf(call.name, call.result, call.isError);

  return (
    <>
    <details
      id={toolAnchor(call.id)}
      className={`group/tool rounded-md border text-xs ${call.isError ? "border-destructive/40" : ""}`}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 select-none [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0 transition-transform group-open/tool:rotate-90" />
        <span className="font-mono font-medium">{call.name}</span>
        {summary && <span className="text-muted-foreground truncate font-mono">{summary}</span>}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {running ? (
            call.awaitingApproval ? (
              <span className="text-ucch-active">needs approval</span>
            ) : (
              <Loader2Icon className="text-muted-foreground size-3 animate-spin" />
            )
          ) : (
            <>
              {call.unfinished && <span className="text-warning">no result</span>}
              {call.isError && <span className="text-destructive">failed</span>}
              {duration && <span className="text-muted-foreground tabular-nums">{duration}</span>}
            </>
          )}
        </span>
      </summary>

      <div className="flex flex-col gap-2 border-t px-3 py-2">
        <Block label="Input" text={formatInput(call.input)} />
        {call.result !== null && (
          <Block label={call.isError ? "Error" : "Result"} text={call.result} error={call.isError} />
        )}
      </div>
    </details>
    {/* Outside the collapsed row: what the agent saw is worth seeing without opening it. */}
    {media.length > 0 && <ToolMedia media={media} />}
    </>
  );
}

function Block({ label, text, error }: { label: string; text: string; error?: boolean }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-muted-foreground text-[0.7rem] tracking-wide uppercase">{label}</span>
      {/* Capped and scrollable: a `grep` across a repository must not push
          the composer off the bottom of the screen. */}
      <pre
        className={`bg-muted/50 max-h-40 overflow-auto rounded p-2 font-mono text-xs whitespace-pre-wrap @md:max-h-64 ${
          error ? "text-destructive" : ""
        }`}
      >
        {text}
      </pre>
    </div>
  );
}

function Caret() {
  return <span className="bg-ucch-active ml-0.5 inline-block h-4 w-1.5 align-text-bottom" />;
}

/** The arguments as the model sent them, pretty-printed where they are JSON. */
function formatInput(input: unknown): string {
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    // Circular, or something else JSON cannot hold. Showing what it is beats
    // an empty block.
    return String(input);
  }
}

/** How each mode is named and drawn wherever it is shown. */
export const MODE_LABEL: Record<MessageMode, string> = {
  research: "Research",
  documentation: "Documentation",
  design: "Design",
};
export const MODE_ICON: Record<MessageMode, typeof TelescopeIcon> = {
  research: TelescopeIcon,
  documentation: FileTextIcon,
  design: PaletteIcon,
};
