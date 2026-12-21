"use client";

import { ProjectDevices } from "./project-devices";
import { useShell } from "@/lib/workspace-context";
import { AttachmentThumb, thumbKindOf } from "@/components/attachment-thumb";
import { createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type ReactNode, type Ref } from "react";
import {
  AlertCircleIcon,
  CircleCheckBigIcon,
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  AsteriskIcon,
  ArrowRightLeftIcon,
  ArrowUpIcon,
  BlocksIcon,
  BotIcon,
  BrainIcon,
  BugIcon,
  CompassIcon,
  ListChecksIcon,
  ListTodoIcon,
  ListOrderedIcon,
  SquareArrowOutUpRightIcon,
  MessageCircleQuestionIcon,
  CheckIcon,
  CodeIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CopyIcon,
  DownloadIcon,
  EraserIcon,
  FileTextIcon,
  FoldVerticalIcon,
  GaugeIcon,
  HandIcon,
  Loader2Icon,
  PaletteIcon,
  PaperclipIcon,
  PencilIcon,
  MicIcon,
  MicOffIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchCheckIcon,
  SparklesIcon,
  SquareIcon,
  TelescopeIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
  UploadIcon,
  AtSignIcon,
  UsersIcon,
  XIcon,
  RepeatIcon,
} from "lucide-react";

import { DRAG_TYPE as TREE_DRAG_TYPE, useFilesPanel } from "@/components/files-panel";
import {
  EffortSelect,
  ModelSelect,
  describeEffort,
  NATIVE_EFFORTS,
  sourcesOf,
  useModels,
  type ModelChoice,
} from "@/components/model-picker";
import { bareModelId, keyedModel, parseKeyedModel } from "@/lib/model-keys";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  clipboardFiles,
  composeMessage,
  describeAttachment,
  excludedReason,
  formatBytes,
  isPlaceable,
  modelImages,
  pasteCarriesText,
  previewKindOf,
  pendingImageCount,
  findLinks,
  linkLabel,
  readAttachment,
  tokenLabel,
  withStaged,
  type Attachment,
} from "@/lib/attachments";
import { UploadTracker } from "@/lib/upload-tracker";
import {
  AttachmentPreviewDialog,
  type PreviewableAttachment,
} from "@/components/attachment-preview";
import { ImageEditorDialog } from "@/components/on-demand";
import { useVoiceInput, type VoiceState } from "@/lib/use-voice-input";
import { insertTranscript } from "@/lib/voice-transcribe";
import { discardUpload, stageLink, stageUpload, uploadContentUrl } from "@/lib/uploads-api";
import { carriesResource, readResourceDrag, resourceAsFile, type ResourceDragPayload } from "@/lib/resources-api";
import { AccessSelect } from "@/components/access-select";
import { ContextMeter } from "@/components/context-meter";
import { useContextHandoffRatio } from "@/lib/context-handoff";
import { publishContextReading, publishProjectThread, type ContextReading } from "@/lib/context-meter-store";
import { HarnessIcon } from "@/components/harness-icon";
import { InlineError } from "@/components/layout/inline-error";
import { Markdown, StreamingMarkdown } from "@/components/markdown";
import { ToolWidget } from "@/components/widget-frame";
import { GenerationCard } from "@/components/generation-card";
import { generationKind } from "@/lib/generation";
import { ChatImageHostProvider, ToolMedia } from "@/components/chat-image";
import { browserMediaOf } from "@/lib/browser-media";
import { targetOf } from "@/lib/project-target";
import { insertPullMention, pullMentionAt, rankPulls, type PullMention } from "@/lib/pull-mention";
import { usePulls } from "@/lib/queries/pulls";
import { PullStateIcon } from "@/components/git/pull-state";
import { PullRefsProvider, PullRefText } from "@/components/pull-ref";
import { WidgetHostProvider, type WidgetHost } from "@/lib/widget-host";
import { fetchHarnessSettings, resumeSessionNow } from "@/lib/workspace-api";
import { defaultModelAmong, useWorkspaceSessionDefaults } from "@/lib/session-defaults";
import { cliContextWindow, isShowWidgetTool } from "@ucch/protocol/plain";
import { AgentsProgress, TurnProgress } from "@/components/turn-progress";
import { PermissionPromptCard } from "@/components/permission-prompt";
import { subagentConversation, subagentParentRequest } from "@/lib/subagent-chat";
import { CouncilCard } from "@/components/council-card";
import { PeerReviewCard, type ReviewModelChoice } from "@/components/peer-review-card";
import { AgentSessionMessage, SubagentCard, SubagentComposer, SubagentDetail, SubagentGroup } from "@/components/subagent-card";
import { SteerNote, SupervisorNote, TranscriptTurn } from "@/components/chat-transcript";
import { ConversationRail, type RailTurn } from "@/components/conversation-rail";
import { useActiveTurn, useTurnShortcuts } from "@/hooks/use-active-turn";
import { turnPreview } from "@/lib/turn-spy";
import { useChatViewMode, type ChatViewMode } from "@/lib/chat-view-mode";
import {
  followUpHarness,
  lineageKey,
  lineageOf,
  publishLineage,
  publishShellCalls,
  shellCallsOf,
  toolAnchor,
} from "@/lib/subagent-lineage";
import { UcchClient, type ClientEvent } from "@/lib/client";
import { openSessionReplay, type SessionReplay } from "@/lib/session-replay";
import { park, unpark } from "@/lib/session-stage";
import { useMessageWindow } from "@/hooks/use-message-window";
import { messageShift } from "@/lib/message-window";
import { useSettledMessages } from "@/hooks/use-settled-messages";
import { useEffectOnChange } from "@/hooks/use-effect-on-change";
import type { ThreadStore, LiveTurn } from "@/lib/thread-store";
import {
  readLastModel,
  readLastProvider,
  rememberLastModel,
  rememberLastProvider,
} from "@/lib/model-preference";
import { ProviderSelect, useAccounts, useProviders } from "@/components/provider-picker";
import { AntigravityQuotaIndicator } from "@/components/antigravity-settings";
import { ChoicePromptCard } from "@/components/choice-prompt";
import { PausedBySidebar, PausedCard, ResumeCard } from "@/components/resume-card";
import { useProjectSessions } from "@/lib/project-sessions";
import { describeOutstanding, outstandingWork, publishSessionActivity, sessionStatus } from "@/lib/session-activity";
import {
  billingLabel,
  fetchProjectAccounts,
  hasAntigravity,
  providerBlocker,
  saveProjectDefaultAccount,
  type AgentAccount,
  type ProviderId,
} from "@/lib/providers-api";
import { composerGlassStyle, useComposerGlass } from "@/lib/composer-glass";
import { composerMaxLines, MIN_COMPOSER_LINES } from "@/lib/composer-size";
import { historyDirection, idleCursor, step, type HistoryCursor } from "@/lib/prompt-history";
import {
  atBottom,
  promptNeighbours,
  visionWarning,
  type PromptNeighbours,
} from "@/lib/thread-position";
import {
  describeCompaction,
  describeSent,
  describeGate,
  describeStop,
  describeTiming,
  formatCookTime,
  formatDuration,
  isSubagentCall,
  splitThinking,
  overlayLive,
  summariseInput,
  toMessages,
  type ChatMessage,
  type CompactionPart,
  type SteerPart,
  type SupervisorPart,
  type HarnessSwitch,
  type ToolPart,
} from "@/lib/chat-messages";
import { readRatings, writeRating, type Rating } from "@/lib/chat-feedback";
import { copyText } from "@/lib/clipboard";
import { codeChatPrompt, type CodeReference } from "@/lib/code-chat";
import { basename, dirname } from "@/lib/files-api";
import { flattenEntries } from "@/lib/file-tree";
import { insertDroppedMentions, insertMention, mentionAt, rankEntries, type Mention } from "@/lib/file-mention";
import {
  AGENT_MENTION_MAX,
  agentArgsAt,
  closeAgentArgs,
  insertAgentMention,
  matchAgentMentions,
  namedModels,
  pickAgentModel,
  SAME_MODEL,
  type AgentArgs,
} from "@/lib/composer-mention";
import { parseDirectives } from "@ucch/protocol/plain";
import { runGoal, asideQuestion, isBareCommand, isExportChat, matchCommands, matchOptions, SLASH_COMMANDS, slashAt, type Slash } from "@/lib/slash-commands";
import { downloadChatExport } from "@/lib/chat-export";
import { PlanReadyCard } from "@/components/plan-ready";
import { RunApprovalCard, RunCard, RunNeedsPersonCard, type RunControl, type RunExtension } from "@/components/run-card";
import { currentRun, deriveRuns, needsPersonFeatures } from "@/lib/run-state";
import { PlanQuestionsCard } from "@/components/plan-questions";
import { KnowledgeBaseSelect, KnowledgeModeSubmenu, useKnowledgeChoice } from "@/components/knowledge/knowledge-picker";
import { toMessageKnowledge, type KnowledgeChoice } from "@/lib/knowledge-api";
import { ComposerMenu, type MenuRow } from "@/components/composer-menu";
import { FileTypeIcon } from "@/components/file-type-icon";
import { ConversationSkeleton } from "@/components/page-skeletons";
import type { ComposerDraft, MessageImage, MessageMode, PlanStage, QueueReason, ReasoningEffort } from "@ucch/protocol";
import { CLAUDE_DEFAULT_EFFORT } from "@ucch/protocol/plain";
import type { Project, ProjectSession } from "@/lib/session";
import { ServerError } from "@/lib/client";
import { createComposerSync, type ComposerSync } from "@/lib/composer-sync";
import { isOwnChange, othersAt, usePresence, usePresenceLocation, useProjectEvents, useRealtime } from "@/lib/realtime";
import { isTaskThreadTitle, listWorkspaceTasks, plannedTasks, startTask, type Task } from "@/lib/tasks-api";
import { queueActive, useSessionQueue } from "@/lib/session-queue";
import { TaskQueueCard } from "@/components/tasks/task-queue-card";
import { addPendingTasks, appendToDraft, isTaskUpload, takePendingTasks, taskDraft } from "@/lib/task-draft";
import { TASK_PRIORITY_LABELS } from "@ucch/protocol/plain";
import {
  keepSession,
  removeWhenLeft,
  SettleConflictError,
  settleProjectSession,
  settleWorkspaceSession,
  startProjectSession,
} from "@/lib/project-sessions";
import { createProject, NEW_SESSION_NAME } from "@/lib/create-project";
import { projectHref, settingsPageHref } from "@/lib/sections";
import { TransitionLink, useTransitionRouter } from "@/lib/view-transitions";
import { usePathname, useSearchParams } from "next/navigation";
import { qk } from "@/lib/query-keys";
import { useInvalidate } from "@/lib/use-invalidate";
import { afterNextPaint, reportVital } from "@/lib/vitals";
import { useViewerFirstName } from "@/components/viewer";
import { useAccountAccess } from "@/lib/account-access";
import { useRunCheck } from "@/lib/use-run-check";

/** Which menu the composer has open, and the word it was opened by. */
type ComposerMenuState =
  | { kind: "mention"; mention: Mention }
  | { kind: "slash"; slash: Slash }
  | { kind: "agent"; args: AgentArgs }
  | { kind: "pull"; mention: PullMention };

/**
 * The conversation view for one project -- or, given `session`, for that one
 * session of it, the conversation `/{ws}/p/{project}/{session}` names.
 *
 * Everything on screen is derived from the event log rather than held
 * separately: a message is what the server recorded, and a reply in progress
 * is the deltas that have arrived so far. Reloading mid-turn therefore shows
 * the same thread, because there is no local state to lose.
 */
/** A thread's shared prompt box, held across a session being hidden. */
interface ComposerHold {
  client: UcchClient;
  threadId: string;
  sync: ComposerSync;
  off: () => void;
}

/** A page marked up in the Browser view: what to add to the draft, and its picture. */
export type BrowserReference = { token: number; text: string; file: File };

export function ProjectChat({ project, session, gitRepair, browserRef }: { project: Project; session?: ProjectSession; gitRepair?: { token: number; text: string } | null; browserRef?: BrowserReference | null }) {
  const sessionId = session?.id ?? null;
  const sessionProvider = session?.provider ?? null;
  const transitionRouter = useTransitionRouter();
  // How see-through the composer's frosted fill is (Appearance).
  const composerGlass = useComposerGlass();
  // The tab's one socket (`realtime.tsx`), shared with every other view:
  // the chat holds its thread's subscription on it rather than opening a
  // socket of its own. A ref as well, because the composer needs it without
  // re-rendering when it changes.
  const { client: sharedClient } = useRealtime();
  const clientRef = useRef<UcchClient | null>(sharedClient);
  clientRef.current = sharedClient;
  const [threadId, setThreadId] = useState<string | null>(null);
  // Until the opening thread's newest turns have replayed, an empty `events` means
  // "not here yet" rather than "nothing said", and the list is a skeleton.
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<readonly Attachment[]>([]);
  /**
   * The code the next message is about, from the editor's `:chat`.
   *
   * Shown as a chip and folded into the text on send -- "refer line 12 inside
   * file src/app.ts, ..." -- rather than typed into the draft, so what you
   * write is only the instruction and the location cannot be edited away by
   * accident. One at a time: a second `:chat` replaces it.
   */
  const [reference, setReference] = useState<CodeReference | null>(null);
  const [sending, setSending] = useState(false);
  /**
   * A send is queued behind uploads still in flight. Sending goes out on its
   * own once the last one settles; the send button cancels the wait.
   */
  const [waitingForUploads, setWaitingForUploads] = useState(false);
  const [uploadTick, setUploadTick] = useState(0);
  const uploads = useRef<UploadTracker | null>(null);
  uploads.current ??= new UploadTracker(() => setUploadTick((t) => t + 1));
  const [cancelling, setCancelling] = useState(false);
  /** `/btw` questions asked here, and their answers as they come: shown once, never stored. */
  const [asides, setAsides] = useState<{ id: string; question: string; answer?: string; error?: string }[]>([]);
  /**
   * Send the box as soon as the thread is free: Ctrl+Enter stops the agent
   * and sends once it has, and a steer that found the turn already over goes
   * as an ordinary message.
   */
  const [sendNext, setSendNext] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * The attachment being looked at, or null.
   *
   * Held by the chat rather than by each tag: one dialog for the whole
   * conversation, and the composer's chips open the same one, so a preview
   * cannot be opened twice over itself.
   */
  const [previewing, setPreviewing] = useState<PreviewableAttachment | null>(null);
  /**
   * The image being drawn on or cropped, or null.
   *
   * `replaceId` names the composer chip the result takes the place of. A
   * picture from a sent message has none: the message is history, so its edit
   * arrives as a new attachment instead.
   */
  const [editing, setEditing] = useState<{
    source: PreviewableAttachment;
    replaceId: string | null;
  } | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /**
   * One element per message, by index, for the arrows that walk between
   * prompts. A map rather than ids in the DOM: two chats for two projects
   * can be mounted in one page, and `getElementById` would find the wrong one.
   */
  const blockRefs = useRef(new Map<number, HTMLDivElement>());
  /**
   * One ref callback per position, the same on every render: a new one
   * each time would draw every memoised message again for nothing.
   */
  const blockRefCallbacks = useRef(new Map<number, (el: HTMLDivElement | null) => void>());
  const blockRef = useCallback((i: number) => {
    let callback = blockRefCallbacks.current.get(i);
    if (!callback) {
      callback = (el) => {
        if (el) blockRefs.current.set(i, el);
        else blockRefs.current.delete(i);
      };
      blockRefCallbacks.current.set(i, callback);
    }
    return callback;
  }, []);
  const draftRef = useRef<HTMLTextAreaElement>(null);
  // For callbacks declared above `invalidate` (the send path links tasks with it).
  const invalidateRef = useRef<ReturnType<typeof useInvalidate>>(() => {});
  useEffectOnChange(() => {
    if (!gitRepair) return;
    setDraft((current) => current.trim() ? `${current}\n\n${gitRepair.text}` : gitRepair.text);
    setReference(null);
    requestAnimationFrame(() => draftRef.current?.focus({ preventScroll: true }));
  }, [gitRepair]);
  const fileRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  /**
   * The chat's own height, watched rather than measured once.
   *
   * What the composer's growth is budgeted against. The panel is not the
   * window: the file tree opens beside it and the sidebar collapses, so its
   * height and width both change without the viewport doing anything.
   */
  const [panelHeight, setPanelHeight] = useState(0);
  useEffect(() => {
    const element = panelRef.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) =>
      setPanelHeight(entry!.contentRect.height),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  /**
   * The file tree, told about every file the agent writes.
   *
   * `file.changed` arrives on this thread's own subscription -- the agent
   * emits it from inside the turn -- so the panel is refreshed from the
   * subscription that is already open (`openThread`), and an open file the
   * model rewrote is reread underneath the editor.
   */
  const { workspaces } = useShell();
  const { noteChanged, tree, setMode: setView, openFile } = useFilesPanel();
  const noteChangedRef = useRef(noteChanged);
  noteChangedRef.current = noteChanged;

  // Every key the account has, each model under the key it bills.
  const { models, defaultModel } = useModels({ keyed: true });
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState<ReasoningEffort>("off");

  /**
   * Which backend the next message goes to.
   *
   * Four sources, narrowest first: the thread's binding once it has run,
   * this project's last choice, the workspace's default for new sessions
   * (Workspace Settings -> General), then the account's default from
   * Settings. The bound one is the only hard fact -- the server refuses a
   * send that disagrees with it -- so it overrides the others rather than
   * joining them.
   */
  const providers = useProviders();
  const workspaceDefaults = useWorkspaceSessionDefaults(project.workspaceId);
  const [boundProvider, setBoundProvider] = useState<ProviderId | null>(null);
  const [chosenProvider, setChosenProvider] = useState<ProviderId | null>(null);
  const provider: ProviderId =
    boundProvider ?? chosenProvider ?? workspaceDefaults.provider ?? providers.defaultProvider ?? "native";
  const cli = provider !== "native";
  // What the effort picker calls `off`: Claude Code runs at UCCH's default.
  const offMeans = provider === "claude" ? CLAUDE_DEFAULT_EFFORT : cli;
  // The subscription account: the session's own once bound to one, else
  // the person's default for this project (the account a first turn uses).
  const { accounts } = useAccounts();
  const [boundProfileId, setBoundProfileId] = useState<string | null>(session?.profileId ?? null);
  const [projectDefaults, setProjectDefaults] = useState<Partial<Record<string, string>>>({});
  useEffect(() => {
    let live = true;
    fetchProjectAccounts(project.hash).then(
      (value) => live && setProjectDefaults(value.defaults),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [project.hash]);
  const currentProfileId = boundProfileId ?? projectDefaults[provider] ?? null;

  /**
   * The mode the next message runs in, or null for an ordinary coding turn.
   * Stays on across sends, like a mode rather than an attachment: a person
   * researching, or working on a document, asks several things in a row.
   * One value rather than a flag per mode, so turning one on turns the
   * other off.
   *
   * Any provider, any thread. Research on the native loop is the turn; on
   * Claude Code or Codex it runs first, on OpenRouter, and the CLI is handed
   * the brief with the message. Documentation on the native loop gets the
   * typed document tools; a CLI is handed the same rules and scripts.
   */
  const [mode, setMode] = useState<MessageMode | null>(null);
  const research = mode === "research";
  const documentation = mode === "documentation";
  /**
   * Plan mode (`/plan`), as the Claude Code and Codex CLIs have it: messages
   * go as read-only drafts, the agent asks what it needs and proposes a
   * plan, and running it is the person's call (`PlanReadyCard`). Not one of
   * the pipeline modes -- a plan turn is a coding turn -- but never on with
   * one either.
   */
  const [planning, setPlanning] = useState(false);
  /**
   * "Keep going until done" (plan15 L1): the next message starts a run with
   * it as the goal instead of an ordinary turn. Off after it has started:
   * a session holds one run at a time, and runs are opt-in.
   */
  const [untilDone, setUntilDone] = useState(false);
  const toggleMode = useCallback((next: MessageMode) => {
    setPlanning(false);
    setMode((current) => (current === next ? null : next));
  }, []);
  const togglePlanning = useCallback(() => {
    setMode(null);
    setPlanning((current) => !current);
  }, []);
  /**
   * Designer mode (`/design`): the session's, not the message's. It stays on
   * across messages and reloads until turned off, and every message sent
   * while it is on is a design turn -- unless that message asks for plan,
   * research or documentation, which win for that one message. Kept on the
   * thread (`thread.update`), so every window on it agrees.
   */
  const [designOn, setDesignOn] = useState(session?.design ?? false);

  const chooseProvider = useCallback(
    (id: ProviderId) => {
      setChosenProvider(id);
      rememberLastProvider(project.id, id);
    },
    [project.id],
  );
  /**
   * The model under a CLI harness. Its own state, remembered under its own
   * key, so switching harnesses and back loses neither choice: the
   * OpenRouter catalogue and a CLI's short list have nothing in common.
   */
  const [cliModel, setCliModel] = useState("");
  const cliKey = `${project.id}:${provider}`;

  /**
   * What the model picker offers: the OpenRouter catalogue, or the chosen
   * harness's own list shaped like it, so one combobox serves both.
   */
  const modelKeyId = parseKeyedModel(model)?.keyId ?? null;
  const catalogue: ModelChoice[] = useMemo(() => {
    // Under Custom the key is picked in the harness list, so the model list
    // is that key's models alone -- no row of keys to choose between again.
    if (!cli) return modelKeyId ? models.filter((m) => m.source?.id === modelKeyId) : models;
    const card = providers.cards?.[provider];
    return (card?.models ?? []).map((m) => ({
      id: m.id,
      name: m.name,
      provider: card?.label ?? provider,
      contextLength: null,
      reasoning: false,
      // The CLIs' short lists are all vision models; the picker has no
      // reason to say otherwise, and no catalogue to read it from.
      images: true,
    }));
  }, [cli, models, modelKeyId, providers.cards, provider]);

  /**
   * The first `@reviewer` / `@council` mistake in the draft, as the server
   * would refuse it (plan4 §4.1). Not while the model step is still open:
   * an unfinished `@reviewer(` is not an error yet.
   */
  const directiveError = useMemo(() => {
    if (!/@(reviewer|council)/i.test(draft)) return null;
    const planned = /^\/plan\s+(\S[\s\S]*)$/.exec(draft);
    return parseDirectives(planned ? planned[1]! : draft).errors[0]?.message ?? null;
  }, [draft]);

  /** What "Review with…" offers: every signed-in CLI harness's models. */
  const reviewModels: ReviewModelChoice[] = useMemo(
    () =>
      Object.values(providers.cards ?? {}).flatMap((card) =>
        card && card.models ? card.models.map((m) => ({ id: m.id, label: `${m.name} · ${card.label}` })) : [],
      ),
    [providers.cards],
  );
  const deliberationHost = useMemo(() => ({ threadId, models: reviewModels }), [threadId, reviewModels]);

  // A CLI harness always has a model selected -- the remembered one for this
  // project and harness, else the first it offers -- so every prompt names
  // the model the picker shows rather than leaving it to the CLI's default.
  useEffect(() => {
    if (!cli || catalogue.length === 0) return;
    if (catalogue.some((m) => m.id === cliModel)) return;
    const remembered = readLastModel(cliKey);
    // A choice saved as a CLI alias (`opus`, from before the list named
    // versions) carries over to that family's model on the list.
    const family = remembered?.replace(/\[[^\]]*\]$/, "");
    const kept =
      catalogue.find((m) => m.id === remembered) ??
      (family ? catalogue.find((m) => m.id.startsWith(`claude-${family}-`)) : undefined);
    const preferred =
      workspaceDefaults.provider === provider ? defaultModelAmong(workspaceDefaults.model, catalogue) : null;
    setCliModel(kept?.id ?? preferred ?? catalogue[0]!.id);
  }, [cli, catalogue, cliModel, cliKey, provider, workspaceDefaults.provider, workspaceDefaults.model]);

  const activeModel = cli ? cliModel : model;

  /**
   * Which project the current choice belongs to.
   *
   * The composer is not remounted when you move between projects, so without
   * this the model would carry over from the last one -- and an effect that
   * only looked at `model` being empty could never tell "nothing chosen yet"
   * apart from "chosen, for a different project".
   */
  const modelProject = useRef<string | null>(null);
  // The workspace's default Custom model, as the catalogue lists it.
  const workspaceNativeModel =
    workspaceDefaults.provider === "native" ? defaultModelAmong(workspaceDefaults.model, models) : null;

  useEffect(() => {
    if (modelProject.current !== project.id) {
      // A project opens on whichever model it was last talked to with, and
      // falls back to the server's default the first time.
      modelProject.current = project.id;
      setModel(readLastModel(project.id) ?? workspaceNativeModel ?? defaultModel ?? "");
      const remembered = readLastProvider(project.id);
      setChosenProvider(isProviderId(remembered) ? remembered : null);
      return;
    }
    // Same project, and the catalogue arrived after the first render with
    // nothing remembered to show in the meantime.
    if (!model && (workspaceNativeModel ?? defaultModel)) setModel(workspaceNativeModel ?? defaultModel ?? "");
    // The workspace's settings landed after the catalogue: a project with
    // nothing remembered moves from the account default onto them.
    else if (workspaceNativeModel && model === defaultModel && model !== workspaceNativeModel && !readLastModel(project.id)) {
      setModel(workspaceNativeModel);
    }
  }, [project.id, defaultModel, model, workspaceNativeModel]);

  // A remembered model under a named key that has since been removed would
  // only fail the next turn; it goes back to the default instead.
  useEffect(() => {
    if (models.length === 0 || !defaultModel || !parseKeyedModel(model)) return;
    if (!models.some((m) => m.id === model)) setModel(defaultModel);
  }, [models, model, defaultModel]);

  const chooseModel = useCallback(
    (id: string) => {
      if (cli) {
        setCliModel(id);
        rememberLastModel(cliKey, id);
      } else {
        setModel(id);
        rememberLastModel(project.id, id);
      }
    },
    [cli, cliKey, project.id],
  );

  // The named keys Custom can bill, by the names given them in Settings ->
  // Providers, and the one the current model is under.
  const modelKeys = useMemo(() => sourcesOf(models), [models]);

  /**
   * Moves Custom onto another key: the same model under it when that key
   * carries it, else the account's default there, else its first model.
   */
  const chooseModelKey = useCallback(
    (keyId: string) => {
      const under = models.filter((m) => m.source?.id === keyId);
      if (under.length === 0) return;
      const ids = new Set(under.map((m) => m.id));
      const same = keyedModel(keyId, bareModelId(model));
      const fallback = defaultModel ? keyedModel(keyId, bareModelId(defaultModel)) : null;
      const next = ids.has(same) ? same : fallback && ids.has(fallback) ? fallback : under[0]!.id;
      setModel(next);
      rememberLastModel(project.id, next);
    },
    [models, model, defaultModel, project.id],
  );

  const reasons = models.find((m) => m.id === model)?.reasoning ?? false;

  /**
   * The effort levels the chosen model takes, or null for none. OpenRouter
   * says per model whether it reasons; a CLI lists its levels per model, and
   * one that lists none gets no control at all.
   */
  const effortLevels: readonly ReasoningEffort[] | null = useMemo(() => {
    if (!cli) return reasons ? NATIVE_EFFORTS : null;
    const levels = providers.cards?.[provider]?.models.find((m) => m.id === cliModel)?.efforts;
    return levels?.length ? ["off", ...levels] : null;
  }, [cli, reasons, providers.cards, provider, cliModel]);
  // One choice serves every harness, so a level the current model does not
  // take -- `max`, carried back to OpenRouter -- falls back to the default
  // rather than being sent to be refused.
  const sentEffort: ReasoningEffort =
    effortLevels?.includes(effort) ? effort : "off";
  /** What a `/queue` started here runs on: the box's harness, model and effort, as a send would. */
  const queueAgent = useMemo(
    () => ({
      provider,
      ...(activeModel ? { model: activeModel } : {}),
      ...(effortLevels ? { effort: sentEffort } : {}),
    }),
    [provider, activeModel, effortLevels, sentEffort],
  );

  /**
   * Pictures attached to a model that cannot look at them.
   *
   * Checked here rather than left to the server, which would fail the turn
   * after the message has left the composer. Only the native loop has a
   * catalogue that says; a CLI harness is trusted to see.
   */
  const vision = cli
    ? null
    : visionWarning(pendingImageCount(attachments), models.find((m) => m.id === model));

  /**
   * The thread on screen, and the store its events are kept in
   * (`thread-store.ts`): the conversation and what is streaming into it,
   * apart from the client's capped history of everything.
   *
   * Holds the thread's subscription for as long as it is on screen, and
   * resolves once its newest turns have replayed; a long thread's older ones
   * come in above them after that. The subscription's own events
   * fill the store, the replay included even when another view had the
   * thread open first; the acks to this tab's commands come through
   * `onEvent`, ahead of their push, and only logged events are taken from
   * there -- a token would arrive twice.
   */
  const threadStoreRef = useRef<SessionReplay | null>(null);
  const [threadStore, setThreadStore] = useState<ThreadStore | null>(null);
  const openThread = useCallback((client: UcchClient, id: string): Promise<void> => {
    threadStoreRef.current?.off();
    const replay = openSessionReplay(client, id, (path, change) => noteChangedRef.current(path, change));
    threadStoreRef.current = replay;
    setThreadStore(replay.store);
    setThreadId(id);
    return replay.ready;
  }, []);

  /**
   * The events of the thread on screen, in two parts: what has settled --
   * the log, and what finished turns streamed -- and each turn still
   * streaming, with its own events and runs. The store is per thread, so
   * after a context clear the old conversation is not in it; `file.changed`,
   * which is project-scoped and carries no thread, reaches the file panel
   * from `events`.
   */
  const durableEvents = useSyncExternalStore(
    threadStore?.subscribe ?? subscribeToNothing,
    () => threadStore?.durable ?? NO_ROWS,
    () => NO_ROWS,
  );
  // The thread's run (plan15 L1), folded from the same log: the run card,
  // its approval diff and its needs_person card read it.
  const run = useMemo(() => currentRun(deriveRuns(durableEvents)), [durableEvents]);
  const liveTurns = useSyncExternalStore(
    threadStore?.subscribe ?? subscribeToNothing,
    () => threadStore?.live ?? NO_TURNS,
    () => NO_TURNS,
  );
  // Older history still coming in, above what is on screen.
  const backfilling = useSyncExternalStore(
    threadStore?.subscribe ?? subscribeToNothing,
    () => threadStore?.backfilling ?? false,
    () => false,
  );
  // The sent message's turn waiting for the server to have a slot: how many
  // are ahead of it, or null.
  const queuedAhead = useSyncExternalStore(
    threadStore?.subscribe ?? subscribeToNothing,
    () => threadStore?.queued ?? null,
    () => null,
  );
  // Why it waits, so "0 ahead" never reads as stuck.
  const queueReason = useSyncExternalStore(
    threadStore?.subscribe ?? subscribeToNothing,
    () => threadStore?.queueReason ?? null,
    () => null,
  );
  // The provider's own measure of the context, where it sends one (OMP):
  // live, and in place of the estimate from the last turn's usage.
  const measuredContext = useSyncExternalStore(
    threadStore?.subscribe ?? subscribeToNothing,
    () => threadStore?.contextUsage ?? null,
    () => null,
  );
  /**
   * The context window the chosen model works in: the provider's own
   * reading, the CLI's known window, or the catalogue's. Null when nothing
   * says, which the attachment budget treats as a modest model.
   */
  // A reading belongs to the harness and model that took it. After a
  // switch its token count still stands -- the conversation is the same --
  // but its window and handover line are the old model's, so until the new
  // one reports, they come from the chosen model.
  const harnessKey = `${provider}:${activeModel ?? ""}`;
  const [measuredFor, setMeasuredFor] = useState<{ reading: typeof measuredContext; key: string }>({
    reading: measuredContext,
    key: harnessKey,
  });
  if (measuredFor.reading !== measuredContext) setMeasuredFor({ reading: measuredContext, key: harnessKey });
  const measuredWindow = measuredContext && measuredFor.key === harnessKey ? measuredContext : null;
  const windowTokens =
    measuredWindow?.windowTokens ??
    (cli ? cliContextWindow(provider, activeModel) : null) ??
    models.find((m) => m.id === model)?.contextLength ??
    null;

  useEffect(() => {
    const client = sharedClient;
    if (!client) return;

    const leave = () => {
      const replay = threadStoreRef.current;
      threadStoreRef.current = null;
      if (!replay) return;
      // Hidden, not gone: the conversation goes on arriving in its store, and
      // the files it touches are read when the session is next shown.
      replay.attach(undefined);
      park(project.panelKey, "replay", replay, replay.off);
    };

    // Back on screen: everything below was done on the first visit, and what
    // it set has moved on since -- the harness switched, designer mode on.
    const held = unpark<SessionReplay>(project.panelKey, "replay", (replay) => replay.client === client && replay.settled);
    if (held) {
      held.attach((path, change) => noteChangedRef.current(path, change));
      threadStoreRef.current = held;
      return leave;
    }

    let cancelled = false;
    void (async () => {
      // A session's page names its thread. Otherwise -- a session
      // workspace's session, which is a project of its own -- the
      // conversation is the project's newest thread, so a reload continues
      // where it left off; only create when there is none.
      let opened: { id: string; provider?: string | null; profileId?: string | null; design?: boolean } | undefined;
      if (sessionId) {
        opened = { id: sessionId, provider: sessionProvider, profileId: session?.profileId ?? null, design: session?.design ?? false };
      } else {
        const response = await fetch(`/api/projects/${project.hash}/threads`, {
          credentials: "include",
        });
        const listed = response.ok
          ? ((await response.json()) as {
              threads: Array<{ id: string; title?: string; provider?: string | null; profileId?: string | null; parentThreadId?: string | null; design?: boolean }>
            }).threads
          : [];
        // The newest conversation, passing over the Tasks board's own
        // threads and subagents' sessions: those are the agents' work, not
        // where the person left off.
        opened = listed.find((t) => !isTaskThreadTitle(t.title) && !t.parentThreadId);
      }

      if (cancelled) return;
      // Subscribing on a ready socket waits for the ack, which carries the
      // replayed history -- on one still opening it would return at once --
      // and creating a thread needs one too.
      await client.whenReady();
      if (cancelled) return;
      const id = opened?.id ?? (await createThread(client, project));
      if (cancelled || !id) return;

      // A thread that has run is bound to its provider; the picker shows it
      // locked rather than offering a switch the server would refuse.
      setBoundProvider(isProviderId(opened?.provider) ? opened.provider : null);
      setBoundProfileId(opened?.profileId ?? null);
      setDesignOn(opened?.design ?? false);
      await openThread(client, id);
      if (!cancelled) setHistoryLoaded(true);
    })().catch(() => {
      // The socket closing mid-setup is ordinary: unmount, or a drop the
      // client will reconnect from on its own. Either way, stop drawing a
      // skeleton over a conversation that may simply be empty.
      if (!cancelled) setHistoryLoaded(true);
    });

    return () => {
      cancelled = true;
      leave();
    };
    // The session's provider is read once, with its id: it only matters
    // until the thread's own events say otherwise.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sharedClient, project.id, project.hash, project.panelKey, sessionId]);

  /**
   * A new thread started in another window (a fork, a handoff): this one
   * follows it when it was showing the newest conversation -- the one the other
   * window just moved on from. A window deliberately left on an older thread
   * stays there. A project session's page does not follow: it is the
   * conversation its address names, and a new one has an address of its own.
   */
  // Designer mode turned on or off here or in another window on this thread.
  useEffect(() => {
    const client = sharedClient;
    if (!client || !threadId) return;
    const off =
      unpark<{ client: UcchClient; threadId: string; off: () => void }>(project.panelKey, "design", (p) => p.client === client && p.threadId === threadId)?.off ??
      client.onEvent(({ event }) => {
        if (event.type === "thread.updated" && event.threadId === threadId && event.design !== undefined) {
          setDesignOn(event.design);
        }
      });
    return () => park(project.panelKey, "design", { client, threadId, off }, off);
  }, [sharedClient, threadId, project.panelKey]);
  const toggleDesign = useCallback(() => {
    const client = clientRef.current;
    if (!client || !threadId) return;
    const next = !designOn;
    setDesignOn(next);
    // The board is where the work shows: opening it is what turning on means.
    if (next) setView("design");
    client.dispatch({ type: "thread.update", threadId, design: next }).catch(() => setDesignOn(!next));
  }, [designOn, setView, threadId]);

  const threadIdRef = useRef<string | null>(null);
  threadIdRef.current = threadId;
  const newestRef = useRef<string | null>(null);
  useEffect(() => {
    if (threadId && newestRef.current === null) newestRef.current = threadId;
  }, [threadId]);

  useProjectEvents(project.id, (event) => {
    if (sessionId || event.type !== "thread.created" || event.projectId !== project.id) return;
    const followed = threadIdRef.current === newestRef.current;
    newestRef.current = event.threadId;
    if (!followed || threadIdRef.current === event.threadId) return;
    const client = clientRef.current;
    if (!client) return;
    void openThread(client, event.threadId).catch(() => {});
    setBoundProvider(null);
  });

  // Where this window is, and whether anyone else is typing into the same box.
  usePresenceLocation(project.id, threadId ? `thread:${threadId}` : null);
  const viewers = usePresence(project.id);
  // A server admin can take an account's chat away (Settings → Admin → Users):
  // it still reads the session, but has no box to write in.
  const chatAllowed = useAccountAccess().chat;
  // A session on its starter's own subscription cannot run while they have none set up.
  const credentialRefusal = useRunCheck(threadId);
  const othersHere = threadId ? othersAt(viewers, `thread:${threadId}`) : [];
  const [remoteTypingAt, setRemoteTypingAt] = useState(0);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!remoteTypingAt) return;
    const id = window.setTimeout(() => tick((n) => n + 1), 2500);
    return () => window.clearTimeout(id);
  }, [remoteTypingAt]);
  const remoteTyping = Date.now() - remoteTypingAt < 2500;

  /**
   * The prompt box, shared with every window on this thread.
   *
   * What is typed here goes to the server after a short pause and appears in
   * the others as it lands; theirs appears here the same way. Two windows
   * typing at once is a conflict the server settles: the later one's unsent
   * keystrokes are quietly replaced by what the other wrote.
   */
  const syncRef = useRef<ComposerSync | null>(null);
  useEffect(() => {
    const client = clientRef.current;
    if (!client || !threadId) return;
    // A kept session's box goes on following the other windows while hidden.
    // A new sync would start from revision 0 and be refused for ever.
    const hold = (held: ComposerHold) => {
      syncRef.current = held.sync;
      return () => {
        if (syncRef.current === held.sync) syncRef.current = null;
        park(project.panelKey, "composer", held, held.off);
      };
    };
    const held = unpark<ComposerHold>(project.panelKey, "composer", (p) => p.client === client && p.threadId === threadId);
    if (held) return hold(held);
    const sync = createComposerSync({
      delayMs: 120,
      send: (baseRev, draft) => client.updateComposer(threadId, baseRev, draft),
      isConflict: (error) => error instanceof ServerError && error.code === "conflict",
      apply: (draft) => {
        setDraft(draft.text);
        // Files still uploading here are this window's own; keep them.
        setAttachments((current) => [
          ...draft.attachments,
          ...current.filter((a) => a.status === "uploading"),
        ]);
        setReference(draft.reference);
        const synced = draftMode(draft);
        if (synced !== undefined) setMode(synced);
        if (draft.effort !== undefined) setEffort(draft.effort);
      },
    });
    const offEvents = client.onEvent(({ event }) => {
      if (event.type !== "composer.changed" || event.threadId !== threadId) return;
      const own = isOwnChange(event.origin);
      if (!own && event.origin) setRemoteTypingAt(Date.now());
      sync.remote({ rev: event.rev, draft: event.draft, own, typed: !own && !!event.origin });
    });
    const off = () => {
      offEvents();
      sync.dispose();
    };
    return hold({ client, threadId, sync, off });
  }, [threadId, sharedClient, project.panelKey]);

  // Every local change to the box -- typing, a chip, a toggle -- goes out.
  // A change that came in from elsewhere is the synced draft already, and
  // `local` ignores it.
  useEffect(() => {
    syncRef.current?.local(composerDraft(draft, attachments, reference, mode, effort));
  }, [draft, attachments, reference, mode, effort]);

  /**
   * Whether the thread follows the reply as it streams.
   *
   * It does while the reader is at the bottom, and stops the moment they
   * scroll up: a reply that keeps yanking the page down under someone
   * reading an earlier answer is unreadable. `following` is the same fact
   * as state, for the button that offers the way back down.
   */
  const followRef = useRef(true);
  const [following, setFollowing] = useState(true);
  /**
   * The last `scrollTop` seen, to tell the reader scrolling up from the
   * thread growing under them. Only a move *up* stops following: content
   * landing below (a tool's whole output at once, in the transcript view)
   * leaves the box far from the floor without anyone having scrolled, and
   * our own pin to the floor only ever moves down.
   */
  const lastTopRef = useRef(0);
  const noteScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const top = el.scrollTop;
    const movedUp = top < lastTopRef.current - 1;
    lastTopRef.current = top;
    const next = atBottom(el) ? true : movedUp ? false : followRef.current;
    followRef.current = next;
    setFollowing(next);
  }, []);

  /** Puts the box on its floor at once; a smooth scroll lags a streaming reply. */
  const pinToEnd = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastTopRef.current = el.scrollTop;
  }, []);

  const scrollToEnd = useCallback((behavior: ScrollBehavior = "smooth") => {
    followRef.current = true;
    setFollowing(true);
    // The list itself, never `scrollIntoView`: that scrolls every scrollable
    // ancestor too -- the page box in the app shell among them -- and lifts
    // the composer off the floor of the screen.
    const el = listRef.current;
    el?.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  useLayoutEffect(() => {
    if (followRef.current) pinToEnd();
  }, [durableEvents, liveTurns, pinToEnd]);

  // A session shown again is where it was read to, unless it was following.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && !followRef.current) el.scrollTop = lastTopRef.current;
  }, []);

  // Growth that is not a new event -- highlighting, an image loading, a
  // step opened -- moves the floor too; keep up with it while following.
  useEffect(() => {
    const content = listRef.current?.firstElementChild;
    if (!content) return;
    const observer = new ResizeObserver(() => {
      if (followRef.current) pinToEnd();
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [pinToEnd]);

  /** Default or CLI-style transcript, from Settings → Preferences. */
  const viewMode = useChatViewMode();

  /** Scrolls a message to the top of the view, for the prompt arrows. */
  const reachRef = useRef<(position: number) => void>(() => {});
  const jumpTo = useCallback((position: number) => {
    reachRef.current(position);
    // Measured against the list and scrolled there, for the same reason as
    // `scrollToEnd`: `scrollIntoView` would move the page box as well.
    const list = listRef.current;
    const block = blockRefs.current.get(position);
    if (!list || !block) return;
    const top = block.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
    list.scrollTo({ top: top - Number.parseFloat(getComputedStyle(list).paddingTop), behavior: "smooth" });
  }, []);

  /**
   * Grows the composer with its content, up to what the panel can spare.
   *
   * Driven by `draft` rather than by the keydown handler, so every way the
   * text can change is covered -- Shift+Enter, typing, pasting, and the reset
   * to one line after a send -- instead of only the keystrokes we thought to
   * intercept. The height is cleared before measuring because `scrollHeight`
   * reports the content's height *or* the box's, whichever is larger: a box
   * already held open at ten lines would otherwise never report shrinking.
   */
  useEffect(() => {
    const el = draftRef.current;
    if (!el) return;

    el.style.height = "auto";

    // Read the real line height rather than assuming one: the font and
    // leading come from Tailwind classes, and hardcoding a pixel count here
    // would silently drift the moment `text-sm` changes.
    const styles = getComputedStyle(el);
    const lineHeight = Number.parseFloat(styles.lineHeight) || 20;
    // `box-sizing: border-box` is set globally, so the height we assign
    // includes padding and borders while `scrollHeight` excludes the borders.
    const chrome =
      Number.parseFloat(styles.paddingTop) +
      Number.parseFloat(styles.paddingBottom) +
      Number.parseFloat(styles.borderTopWidth) +
      Number.parseFloat(styles.borderBottomWidth);
    const min = lineHeight * MIN_COMPOSER_LINES + chrome;
    const max = lineHeight * composerMaxLines(panelHeight, lineHeight) + chrome;

    // The floor keeps an empty composer the size it has always been, rather
    // than collapsing to a single line the moment this effect takes over.
    el.style.height = `${Math.min(Math.max(el.scrollHeight, min), max)}px`;
    // Only scrolls once it has stopped growing, so the caret stays reachable
    // past the tenth line.
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }, [draft, panelHeight]);

  /**
   * Where a project session's worktree is. Until git has made it nothing can
   * be sent -- the agent would have no tree to work in -- and if git refused,
   * the session cannot run at all and says why. Null for a conversation in
   * the project's main checkout, which has no worktree to wait for.
   */
  const worktree = useMemo(() => {
    if (!session?.branch) return null;
    let state = session.worktreeState;
    let failure = session.worktreeError;
    for (const row of durableEvents) {
      if (row.event.type === "thread.worktree_ready") {
        state = "ready";
        failure = null;
      } else if (row.event.type === "thread.worktree_failed") {
        state = "error";
        failure = row.event.error;
      }
    }
    return { branch: session.branch, state, failure };
  }, [session, durableEvents]);
  const worktreeBlocked = worktree !== null && worktree.state !== "ready";

  // The settled part is folded when it changes -- a tool call, a turn's end
  // -- and the streaming turn is laid over it on every update: only that
  // turn's message is new, so only it draws again.
  const settled = useMemo(() => toMessages(durableEvents), [durableEvents]);
  // Older messages come in above the ones drawn, so a message is known by
  // its position, not its index (`message-window.ts`): its key, its ref and
  // its tick on the rail stay its own.
  const placedRef = useRef({ store: threadStore, messages: settled.messages, origin: 0 });
  if (placedRef.current.messages !== settled.messages) {
    const placed = placedRef.current;
    placedRef.current = {
      store: threadStore,
      messages: settled.messages,
      origin: placed.store === threadStore ? placed.origin + messageShift(placed.messages, settled.messages) : 0,
    };
  }
  const origin = placedRef.current.origin;
  const {
    messages,
    running: turnRunning,
    active,
    prompts,
    compacting,
    compactionError,
    handingOff,
    continuedIn,
    continuedFrom,
    switching,
    choices,
    scheduledResume,
    frozen,
  } = useMemo(() => overlayLive(settled, liveTurns), [settled, liveTurns]);
  // A subagent's session links back to the one that started it.
  // Every session of the project: a subagent's links back to its parent, and
  // a parent reads its children's own status -- a child sent on again by a
  // message is working although its run in this transcript says it failed.
  const { sessions: projectSessions } = useProjectSessions(project);
  const parentSession = session?.parentThreadId ? projectSessions?.find((s) => s.id === session.parentThreadId) : undefined;
  // A switch rebinds the session: the next message goes to the new harness.
  const switchedTo = useMemo(() => messages.findLast((m) => m.switched)?.switched?.to ?? null, [messages]);
  useEffect(() => {
    if (switchedTo) setBoundProvider(switchedTo);
  }, [switchedTo]);
  // A switch that named an account rebinds the session to it.
  const switchedProfile = useMemo(() => {
    const last = messages.findLast((m) => m.switched && m.switched.toProfileId !== undefined)?.switched;
    return last ? (last.toProfileId ?? null) : undefined;
  }, [messages]);
  useEffect(() => {
    if (switchedProfile !== undefined) setBoundProfileId(switchedProfile);
  }, [switchedProfile]);
  // A turn waiting for a slot is the agent's as much as one running: the
  // composer offers Stop, and the server refuses a second message either way.
  const running = turnRunning || queuedAhead !== null;
  // Plan mode stays on while a plan is being worked out, across reloads:
  // the newest message's stage says where the thread is.
  const lastPlanStage = useMemo(() => messages.findLast((m) => m.role === "user")?.plan ?? null, [messages]);
  useEffectOnChange(() => {
    if (lastPlanStage === "draft") {
      setMode(null);
      setPlanning(true);
    } else if (lastPlanStage === "run") setPlanning(false);
  }, [lastPlanStage]);
  // A plan that has been run and finished is done with: plan mode's tag
  // leaves the composer, even if something turned it back on mid-run.
  useEffect(() => {
    if (lastPlanStage === "run" && !turnRunning) setPlanning(false);
  }, [lastPlanStage, turnRunning]);
  // Likewise a research or documentation turn that has finished: its tag
  // leaves the composer, so the next message is an ordinary one unless the
  // person picks the mode again. Only on the turn's end, not on load, so a
  // mode chosen for the next message (and synced back) is not undone.
  const lastSentMode = useMemo(() => messages.findLast((m) => m.role === "user")?.mode ?? null, [messages]);
  const wasRunning = useRef(turnRunning);
  useEffect(() => {
    const ended = wasRunning.current && !turnRunning;
    wasRunning.current = turnRunning;
    if (ended && (lastSentMode === "research" || lastSentMode === "documentation")) setMode(null);
  }, [lastSentMode, turnRunning]);
  /**
   * The newest answer proposed a plan that has not been run or answered yet.
   * Not a run's own answer: one that repeats the plan it carried out is not
   * a new plan to run.
   */
  const planReady = useMemo(() => {
    // A run's line in the transcript is not an answer.
    const last = messages.findLast((m) => !m.runNote);
    if (lastPlanStage === "run") return false;
    return Boolean(last?.role === "assistant" && last.proposedPlan && !last.streaming && !last.error);
  }, [lastPlanStage, messages]);
  /**
   * The newest answer asked questions (`<plan_questions>`) nobody has
   * answered yet: the form above the composer, unless closed to answer in
   * the chat instead (remembered per message).
   */
  const [dismissedQuestions, setDismissedQuestions] = useState<string | null>(null);
  const planQuestions = useMemo(() => {
    const last = messages.findLast((m) => !m.runNote);
    if (last?.role !== "assistant" || !last.planQuestions || last.streaming || last.error || last.proposedPlan) return null;
    return { id: last.turnId ?? `${messages.length}`, questions: last.planQuestions };
  }, [messages]);

  // A CLI's built-in subagent, opened from the session card: its own view
  // over this thread (`?agent=`), as it has no session of its own.
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const agentParam = searchParams?.get("agent") ?? null;
  const detail = useMemo(
    () => (agentParam ? (lineageOf(messages).find((entry) => lineageKey(entry) === agentParam) ?? null) : null),
    [agentParam, messages],
  );
  const detailHarness = detail ? followUpHarness(detail) : null;
  const detailMessages = useMemo(() => detail ? subagentConversation(durableEvents, detail.run.id) : [], [detail, durableEvents]);
  const detailParentRequest = useMemo(() => detail ? subagentParentRequest(messages, detail.callId) : null, [detail, messages]);
  const closeDetail = useCallback(() => transitionRouter.replace(pathname ?? "."), [pathname, transitionRouter]);

  /**
   * The conversation rail: a tick per turn, a turn being a prompt and all the
   * agent did for it. Keyed by the prompt's position (`m3`), which survives
   * the optimistic message turning into the stored one, and older turns
   * coming in above it. Rebuilt on every
   * render while a reply streams, but cheap, and handed on as the same array
   * when no prompt changed, so the rail does not draw again per token.
   */
  const railTurnsRef = useRef<RailTurn[]>([]);
  const railTurns = useMemo(() => {
    const next: RailTurn[] = [];
    messages.forEach((m, i) => {
      if (m.role === "user" && !m.agentMessage && !m.switched && !m.cleared) next.push({ id: turnAnchor(i - origin), preview: turnPreview(m.text, m.attachments) });
    });
    const prev = railTurnsRef.current;
    const same = prev.length === next.length && prev.every((t, i) => t.id === next[i]?.id && t.preview === next[i]?.preview);
    if (!same) railTurnsRef.current = next;
    return railTurnsRef.current;
  }, [messages, origin]);
  // A long conversation is drawn from its end; a jump draws up to its target.
  const { start: firstDrawn, reach } = useMessageWindow(listRef, messages.length, historyLoaded, origin);
  reachRef.current = (position) => reach(position + origin);
  // Not while a reply streams: the last message would be measured half-written.
  useSettledMessages(blockRefs, historyLoaded && !messages.at(-1)?.streaming, [messages.length, firstDrawn]);
  const railIds = useMemo(() => railTurns.map((t) => t.id), [railTurns]);
  const { activeId: activeTurn, scrollToTurn } = useActiveTurn(listRef, railIds, sessionId);
  const selectTurn = useCallback(
    (id: string) => {
      // Stop following first: a token landing mid-jump would otherwise pull
      // the thread back to the floor. Reaching the floor turns it back on.
      followRef.current = false;
      reachRef.current(Number(id.slice(1)));
      scrollToTurn(id);
    },
    [scrollToTurn],
  );
  useTurnShortcuts(panelRef, railIds, activeTurn, selectTurn);
  // The view reads from its top: the prompt first, not the chat's floor.
  const detailKey = detail ? lineageKey(detail) : null;
  useEffectOnChange(() => {
    if (detailKey) listRef.current?.scrollTo({ top: 0 });
  }, [detailKey]);

  // A subagent's session: its task, as the server first sent it, for Rerun.
  const subagentTask = useMemo(
    () => (session?.parentThreadId ? (messages.find((m) => m.role === "user" && m.subagentTask)?.raw ?? null) : null),
    [messages, session?.parentThreadId],
  );

  // The thread's subagents and shell calls, for the session card beside the chat.
  const lineage = useMemo(() => lineageOf(messages), [messages]);
  useEffect(() => {
    publishLineage(lineage);
    publishShellCalls(shellCallsOf(messages));
  }, [lineage, messages]);
  // Whether the session has really finished: no subagent still out, no
  // message waiting for delivery, no call left without a result. The newest
  // answer's footer and the session card both read it.
  const work = useMemo(
    () => outstandingWork({ threadId, messages, lineage, sessions: projectSessions }),
    [threadId, messages, lineage, projectSessions],
  );
  const outstanding = describeOutstanding(work);
  const newestTurn = useMemo(() => messages.findLastIndex((m) => m.role === "assistant" && Boolean(m.turnId)), [messages]);
  const sessionStatusView = useMemo(
    () =>
      sessionStatus({
        running: running || sending || Boolean(compacting),
        queued: queuedAhead !== null && !turnRunning,
        awaitingInput: prompts.length > 0,
        paused: Boolean(frozen || scheduledResume),
        messages,
        work,
      }),
    [running, turnRunning, queuedAhead, sending, compacting, prompts.length, frozen, scheduledResume, messages, work],
  );
  useEffect(() => {
    publishSessionActivity(threadId ? { status: sessionStatusView, work } : null);
  }, [threadId, sessionStatusView, work]);
  useEffect(
    () => () => {
      publishLineage([]);
      publishShellCalls([]);
      publishSessionActivity(null);
    },
    [],
  );

  /**
   * frame-to-paint (lib/vitals.ts): a streamed delta's arrival to the paint
   * of the commit that shows it. One delta at a time -- the oldest still
   * waiting -- and at most two a second, so a stream of sixty tokens a second
   * is sampled rather than reported token by token.
   */
  const deltaAt = useRef<number | null>(null);
  const lastDeltaSample = useRef(0);
  useEffect(() => {
    const client = clientRef.current;
    if (!client) return;
    return client.onEvent(({ event }) => {
      if (event.type !== "agent.text_delta" || event.threadId !== threadIdRef.current) return;
      const now = performance.now();
      if (deltaAt.current === null && now - lastDeltaSample.current >= 500) deltaAt.current = now;
    });
  }, [sharedClient]);
  // `/btw` answers, pushed live and never stored: only this tab's questions.
  useEffect(() => {
    const client = clientRef.current;
    if (!client) return;
    return client.onEvent(({ event }) => {
      if ((event.type !== "aside.answered" && event.type !== "aside.failed") || event.threadId !== threadIdRef.current) return;
      setAsides((current) =>
        current.map((aside) =>
          aside.id !== event.asideId ? aside : event.type === "aside.answered" ? { ...aside, answer: event.answer } : { ...aside, error: event.error },
        ),
      );
    });
  }, [sharedClient]);
  useEffectOnChange(() => setAsides([]), [threadId]);

  /**
   * `/list`: the project's planned tasks -- on the board, not started yet --
   * in a card above the box. Read in the browser; nothing is sent.
   */
  const [plannedList, setPlannedList] = useState<{ tasks?: Task[]; error?: string } | null>(null);
  const listPlanned = useCallback(async () => {
    if (!project.workspaceHash) return;
    setPlannedList({});
    try {
      const tasks = await listWorkspaceTasks(project.workspaceHash, project.hash);
      setPlannedList({ tasks: plannedTasks(tasks) });
    } catch (e) {
      setPlannedList({ error: e instanceof Error ? e.message : String(e) });
    }
  }, [project.workspaceHash, project.hash]);
  useEffectOnChange(() => setPlannedList(null), [project.hash]);

  /**
   * `/queue`: planned tasks run one after the other in this session, by the
   * server. `queueSetup` is the card picking and ordering them; once a queue
   * exists the card shows it, polled while it runs.
   */
  const [queueSetup, setQueueSetup] = useState(false);
  const { queue: sessionQueue, set: setSessionQueue } = useSessionQueue(threadId);
  const [queueDismissed, setQueueDismissed] = useState(false);
  useEffectOnChange(() => {
    setQueueSetup(false);
    setQueueDismissed(false);
  }, [threadId]);
  const openQueue = useCallback(() => {
    setPlannedList(null);
    setQueueDismissed(false);
    setQueueSetup(true);
  }, []);

  /**
   * A task picked from `/list`: its plan goes into the box after whatever is
   * typed, its files as chips. Nothing is sent -- the person edits it, adds
   * to it, and sends it (or not). The send is what starts the task.
   */
  const [pickingTask, setPickingTask] = useState<string | null>(null);
  const pickPlannedTask = useCallback(
    async (task: Task) => {
      if (!threadId || pickingTask) return;
      setPickingTask(task.id);
      try {
        const { text, attachments: files } = await taskDraft(project.hash, [task]);
        setDraft((current) => appendToDraft(current, text));
        setAttachments((current) => [
          ...current,
          ...files.filter((file) => !current.some((a) => a.uploadId === file.uploadId)),
        ]);
        addPendingTasks(threadId, [task]);
        setPlannedList(null);
        requestAnimationFrame(() => {
          const box = draftRef.current;
          if (!box) return;
          box.focus({ preventScroll: true });
          box.setSelectionRange(box.value.length, box.value.length);
        });
      } finally {
        setPickingTask(null);
      }
    },
    [project.hash, threadId, pickingTask],
  );

  useLayoutEffect(() => {
    const at = deltaAt.current;
    if (at === null) return;
    deltaAt.current = null;
    lastDeltaSample.current = performance.now();
    afterNextPaint(() => reportVital("frame-to-paint", performance.now() - at));
  }, [messages]);

  /**
   * Leaving a project session nothing was said in removes it, so starting
   * one and walking away does not leave it in the list. Only a request: the
   * server removes it only if it is still empty -- no turn, no edit, no
   * commit -- so a session holding any work stays whatever this thinks.
   */
  const leftEmpty = useRef(true);
  leftEmpty.current = messages.length === 0 && draft.trim() === "" && attachments.length === 0;
  const sessionHash = session?.hash ?? null;
  const standaloneSession = project.workspaceKind === "session";
  // Any chat can be answered from its workspace's knowledge bases; the pick
  // is the chat's own -- per project session, or per session workspace's session.
  const knowledgeWorkspace = project.workspaceId;
  const [knowledgeChoice, setKnowledgeChoice] = useKnowledgeChoice(knowledgeWorkspace, sessionHash ?? project.id);
  // What the next message carries: nothing on Web only, or before a base is picked.
  const knowledge = knowledgeWorkspace ? toMessageKnowledge(knowledgeChoice) : undefined;
  useEffect(() => {
    if (!sessionHash && !standaloneSession) return;
    const key = sessionHash ?? project.hash;
    keepSession(key);
    return () => {
      if (leftEmpty.current) removeWhenLeft(project.hash, sessionHash);
    };
  }, [project.hash, sessionHash, standaloneSession]);

  // Settled in another window, or from the sidebar: this session is gone,
  // so go to the project, which opens where it was left off.
  useProjectEvents(project.id, (event) => {
    if (event.type !== "thread.removed" || !sessionId || event.threadId !== sessionId) return;
    if (project.workspaceHash) transitionRouter.replace(projectHref(project.workspaceHash, "project", project.hash));
  });

  // A staged file thrown away or placed in the project from another tab:
  // its chip here would send an upload that is no longer there.
  useProjectEvents(project.id, (event) => {
    if (event.type !== "upload.changed") return;
    setAttachments((current) =>
      current.some((a) => a.uploadId === event.uploadId) ? current.filter((a) => a.uploadId !== event.uploadId) : current,
    );
  });

  /**
   * Up / Down (with the caret at the end of the draft, or Alt+Up / Alt+Down
   * anywhere) through what was asked before. The entries are the
   * thread's own user messages, oldest first; the cursor resets whenever the
   * draft is edited by hand so a recalled prompt that was then changed is
   * treated as new typing, not as a position in the walk.
   */
  const history = useRef<HistoryCursor>(idleCursor);

  /**
   * Dictation. The draft and caret as they were when the mic went on, so
   * each transcript (the whole session so far, guesses included) is set
   * in place of the last one rather than added to it.
   */
  const dictation = useRef<{ base: string; caret: number } | null>(null);
  const voice = useVoiceInput({
    hash: project.hash,
    onTranscript: (text) => {
      const at = dictation.current;
      if (!at) return;
      history.current = idleCursor;
      setDraft(insertTranscript(at.base, at.caret, text));
    },
    onError: (message) => setError(message),
  });
  const abortVoice = voice.abort;
  const toggleDictation = useCallback(() => {
    if (voice.state === "listening") {
      voice.stop();
      return;
    }
    if (voice.state !== "idle") return;
    const box = draftRef.current;
    dictation.current = { base: draft, caret: box?.selectionStart ?? draft.length };
    setError(null);
    void voice.start();
  }, [draft, voice]);
  // From the settled messages: what streams changes no prompt, and these
  // stay the same objects while a turn streams.
  const promptHistory = useMemo(
    () => settled.messages.filter((m) => m.role === "user" && !m.agentMessage && m.text.trim()).map((m) => m.text),
    [settled],
  );
  // Older prompts arriving move the entries down: a walk stays on its own.
  const walkedRef = useRef(promptHistory);
  useLayoutEffect(() => {
    const before = walkedRef.current;
    walkedRef.current = promptHistory;
    const { index } = history.current;
    const added = promptHistory.length - before.length;
    if (index === null || added <= 0 || promptHistory[added] !== before[0] || promptHistory.at(-1) !== before.at(-1)) return;
    history.current = { ...history.current, index: index + added };
  }, [promptHistory]);
  const neighbours = useMemo(() => promptNeighbours(settled.messages, origin), [settled, origin]);

  const recall = useCallback(
    (direction: "back" | "forward") => {
      const next = step(history.current, direction, promptHistory, draft);
      if (!next) return;
      history.current = next.cursor;
      setDraft(next.text);
      // The caret at the end, once the textarea has the text: the browser
      // otherwise leaves it where it was, mid-sentence of a different prompt.
      requestAnimationFrame(() => {
        const el = draftRef.current;
        if (el) el.setSelectionRange(el.value.length, el.value.length);
      });
    },
    [draft, promptHistory],
  );

  /**
   * The menus the composer opens over itself: `@` lists the project's files
   * and folders, and puts the picked one's path in the draft; `/` at the start
   * lists the app's own commands. Both are read from the caret rather than
   * from keys, so a click or arrow back into an `@word` reopens its menu.
   */
  const menuListId = useId();
  const mentionEntries = useMemo(() => flattenEntries(tree), [tree]);
  const [menu, setMenu] = useState<ComposerMenuState | null>(null);
  const [menuIndex, setMenuIndex] = useState(0);
  const mentionResults = useMemo(
    () => (menu?.kind === "mention" ? rankEntries(mentionEntries, menu.mention.query) : []),
    [menu, mentionEntries],
  );
  // `#`: the project's pull requests, read once the menu first opens.
  const [pullsWanted, setPullsWanted] = useState(false);
  useEffect(() => {
    if (menu?.kind === "pull") setPullsWanted(true);
  }, [menu]);
  const pullTarget = useMemo(() => targetOf(project), [project]);
  const pullsQuery = usePulls(pullTarget, project.hash, "all", pullsWanted);
  const pullResults = useMemo(
    () => (menu?.kind === "pull" && pullsQuery.data ? rankPulls(pullsQuery.data.pulls, menu.mention.query) : []),
    [menu, pullsQuery.data],
  );
  // The menu Escape closed. React's `onSelect` fires on keyup too, so without
  // this the caret, still in the `@word`, would open it straight back.
  const dismissedMenu = useRef<string | null>(null);
  const trackMenus = useCallback(() => {
    const el = draftRef.current;
    const caret = el && document.activeElement === el && el.selectionStart === el.selectionEnd
      ? el.selectionStart
      : null;
    let next: ComposerMenuState | null = null;
    if (el && caret !== null) {
      const slash = slashAt(el.value, caret);
      // Inside `@reviewer(…)`: the model step, before a file mention could claim the word.
      const args = slash ? null : agentArgsAt(el.value, caret);
      const mention = slash || args ? null : mentionAt(el.value, caret);
      const pull = slash || args || mention ? null : pullMentionAt(el.value, caret);
      next = slash
        ? { kind: "slash", slash }
        : args
          ? { kind: "agent", args }
          : mention
            ? { kind: "mention", mention }
            : pull
              ? { kind: "pull", mention: pull }
              : null;
    }
    const key = next && JSON.stringify(next);
    if (key && key === dismissedMenu.current) next = null;
    else dismissedMenu.current = null;
    // The same menu is kept as the same object, so the selection survives a
    // caret event that changed nothing.
    setMenu((current) => (current && JSON.stringify(current) === key ? current : next));
  }, []);
  // Every change to the draft -- typed, sent, recalled, or synced from another
  // window -- is a chance the caret has left the menu's word.
  useEffect(trackMenus, [draft, trackMenus]);
  useEffect(() => setMenuIndex(0), [menu]);

  /** The draft as given, the caret at `caret`, and the menu re-read from there. */
  const replaceDraft = useCallback((text: string, caret: number) => {
    history.current = idleCursor;
    setDraft(text);
    setMenu(null);
    requestAnimationFrame(() => {
      draftRef.current?.setSelectionRange(caret, caret);
      // The caret may now sit in a menu's word -- inside `@reviewer(…)` for
      // its model step -- which the draft's own change read too early to see.
      trackMenus();
    });
  }, [trackMenus]);

  // Thumbs, per conversation. Read once the thread is known and written
  // through to storage on every click; see lib/chat-feedback.ts for what
  // they are and are not yet.
  const [ratings, setRatings] = useState<Record<string, Rating>>({});
  useEffect(() => {
    setRatings(threadId ? readRatings(threadId) : {});
  }, [threadId]);
  const rate = useCallback(
    (turnId: string, rating: Rating | null) => {
      if (!threadId) return;
      setRatings(writeRating(threadId, turnId, rating));
    },
    [threadId],
  );

  /**
   * Posts one message to the thread with the current model and provider.
   *
   * The composer's send and the editor's `:chat` box both come through here,
   * so a question asked from the file view goes to the same backend, with the
   * same settings, as one typed below the conversation. Throws on failure:
   * what to do with the text then is the caller's decision.
   */
  const dispatchMessage = useCallback(
    async (text: string, images: MessageImage[] = [], stage: PlanStage | null = planning ? "draft" : null) => {
      const client = clientRef.current;
      if (!client || !threadId) throw new Error("The conversation is not connected.");
      const sentMode = stage ? { plan: stage } : mode ? { mode } : designOn ? { mode: "design" as const } : {};
      // Drawn now, not after the server's checks and write: the stored
      // message comes with the ack and takes its place.
      const store = threadStoreRef.current?.store;
      const unpend = store?.threadId === threadId
        ? store.addPending({ type: "user.message", threadId, text, ...(images.length ? { images } : {}), ...sentMode })
        : null;
      // Your own message is the one thing you always want to see land.
      scrollToEnd();
      try {
        await client.dispatch({
          type: "thread.send",
          threadId,
          text,
          ...(images.length ? { images } : {}),
          // A CLI provider names its own models, remembered separately from the
          // OpenRouter one so switching back does not lose either choice.
          ...(cli ? (cliModel ? { model: cliModel } : {}) : model ? { model } : {}),
          // A hidden select sends nothing: an effort left over from the last
          // model would otherwise ride along to one that cannot use it.
          ...(effortLevels ? { effort: sentEffort } : {}),
          provider,
          ...sentMode,
          // The workspace's knowledge bases picked in the composer.
          ...(knowledge ? { knowledge } : {}),
        });
      } finally {
        unpend?.();
      }
      // From here on the thread is bound, whatever the picker said before.
      setBoundProvider(provider);
      scrollToEnd();
      // A planned task put in the box (`/list`, or a session opened on it)
      // starts now that its message went: linked to this session, In progress.
      const started = takePendingTasks(threadId, text);
      if (started.length > 0) {
        void Promise.allSettled(started.map((id) => startTask(id, threadId))).then(() => invalidateRef.current(qk.tasks.all));
      }
    },
    [cli, cliModel, designOn, effortLevels, knowledge, model, mode, planning, provider, scrollToEnd, sentEffort, threadId],
  );

  /**
   * Starts a run with `goal` (plan15 L1): "Keep going until done" or
   * `/run <goal>`. The server opens the first session itself, with a
   * message of its own, so nothing is sent here. The box is cleared at
   * once and put back if the server refuses.
   */
  const startRun = useCallback(
    async (goal: string) => {
      const client = clientRef.current;
      const text = goal.trim();
      if (!client || !threadId || !text || sending || worktreeBlocked) return;
      const sent = draft;
      setSending(true);
      setError(null);
      syncRef.current?.discard();
      setDraft("");
      history.current = idleCursor;
      try {
        await client.dispatch({
          type: "run.start",
          threadId,
          goal: text,
          provider,
          ...(cli ? (cliModel ? { model: cliModel } : {}) : model ? { model } : {}),
        });
        setUntilDone(false);
        setBoundProvider(provider);
        scrollToEnd();
      } catch (e) {
        setDraft(sent);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setSending(false);
      }
    },
    [cli, cliModel, draft, model, provider, scrollToEnd, sending, threadId, worktreeBlocked],
  );
  /** Pause, Resume and Stop on the run card. Throws, for the card to show. */
  const controlRun = useCallback(
    async (type: RunControl) => {
      const client = clientRef.current;
      if (!client || !threadId || !run) throw new Error("The conversation is not connected.");
      await client.dispatch({ type, threadId, runId: run.runId });
    },
    [run, threadId],
  );
  const extendRun = useCallback(
    async (extension: RunExtension) => {
      const client = clientRef.current;
      if (!client || !threadId || !run) throw new Error("The conversation is not connected.");
      await client.dispatch({ type: "run.extend", threadId, runId: run.runId, ...extension });
    },
    [run, threadId],
  );
  const decideFeatures = useCallback(
    async (proposalId: string, approve: boolean) => {
      const client = clientRef.current;
      if (!client || !threadId || !run) throw new Error("The conversation is not connected.");
      await client.dispatch({ type: "run.features_decide", threadId, runId: run.runId, proposalId, approve });
    },
    [run, threadId],
  );
  const settleFeature = useCallback(
    async (featureId: string, status: "open" | "passing") => {
      const client = clientRef.current;
      if (!client || !threadId || !run) throw new Error("The conversation is not connected.");
      await client.dispatch({ type: "run.feature_settle", threadId, runId: run.runId, featureId, status });
    },
    [run, threadId],
  );
  /** Why no run can start here now, or null when one can. */
  const runBlocker = !threadId
    ? "Only in a session"
    : session?.parentThreadId
      ? "A run starts from a main session, not a subagent's"
      : run
        ? "This session already has a run"
        : running
          ? "Wait for the agent to finish"
          : null;

  const invalidate = useInvalidate();
  invalidateRef.current = invalidate;

  const send = useCallback(async () => {
    // Attachments alone are a message: "here, look at this" is a real thing
    // to say, and the files carry it. A code reference alone is not: it says
    // where to look but not what to do.
    // `/plan <request>`: the request is the first draft of a plan, and plan
    // mode stays on for the questions that follow.
    if (!threadId || sending || worktreeBlocked) return;
    // A picture still uploading would reach the model as "failed to upload".
    // Wait for it instead -- the effect below sends once the last one lands.
    // The tracker also covers a file still being read, before its chip shows.
    if ((uploads.current?.size ?? 0) > 0 || attachments.some((a) => a.status === "uploading")) {
      setWaitingForUploads(true);
      return;
    }
    const planned = /^\/plan\s+(\S[\s\S]*)$/.exec(draft);
    const typed = planned ? planned[1]! : draft;
    const text = composeMessage(
      reference ? (typed.trim() ? codeChatPrompt(reference, typed) : "") : typed,
      attachments,
      windowTokens,
    );
    if (!text || !threadId || sending || worktreeBlocked) return;
    // The server would refuse it: the error under the box says why.
    if (parseDirectives(typed).errors.length > 0) return;
    if (planned) {
      setMode(null);
      setPlanning(true);
    }

    // The manifest in `text` describes every attachment; this names the ones
    // the model is shown as pictures. Sent alongside rather than instead:
    // a screenshot the model can see is still a file it can be asked to place.
    const images = modelImages(attachments);

    const sent = { draft, attachments, reference };
    // The server empties the box for every window once the message is in;
    // nothing typed here should race that.
    syncRef.current?.discard();
    abortVoice();
    dictation.current = null;
    setSending(true);
    setError(null);
    setDraft("");
    setAttachments([]);
    setReference(null);
    // A sent prompt is history now, not a position in it.
    history.current = idleCursor;
    try {
      // The server titles the session from this message (engine.ts).
      await dispatchMessage(text, images, planned || planning ? "draft" : null);
    } catch (e) {
      // Put the composer back as it was rather than losing it to a failed
      // send -- including the files, which the user would otherwise have to
      // find on disk a second time.
      setDraft(sent.draft);
      setAttachments(sent.attachments);
      setReference(sent.reference);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  }, [abortVoice, attachments, dispatchMessage, draft, planning, reference, sending, threadId, windowTokens, worktreeBlocked]);

  /** A subagent's session: its task again, as a new turn here. */
  const rerun = useCallback(async () => {
    if (!subagentTask || sending) return;
    setSending(true);
    setError(null);
    try {
      await dispatchMessage(subagentTask);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  }, [dispatchMessage, sending, subagentTask]);

  /**
   * `:chat` from the editor: the lines it was typed over become a chip on the
   * composer, and the composer takes focus for the instruction.
   *
   * Keyed on the token so a second `:chat` over the same lines refocuses; the
   * draft is only overwritten when something was typed after the command,
   * so a half-written question is not lost to a bare `:chat`.
   */
  const { codeChat } = useFilesPanel();
  useEffectOnChange(() => {
    if (!codeChat) return;
    setReference({ path: codeChat.path, from: codeChat.from, to: codeChat.to });
    if (codeChat.initial) setDraft(codeChat.initial);
    // After the sidebar has had a frame to slide in and the dock to take
    // the element: focus on a node that is mid-move does not stick.
    requestAnimationFrame(() => draftRef.current?.focus({ preventScroll: true }));
  }, [codeChat?.token]);

  /**
   * Takes whatever the file manager handed back and stages it on the server.
   *
   * The chip appears before the upload finishes rather than after: picking a
   * 20 MB image should show something immediately, and the chip carries its
   * own state so a slow or failed upload is visible on the file it belongs
   * to instead of as one error for the batch.
   *
   * Uploads run in parallel and each settles its own chip, so one refused
   * file does not hold up the rest.
   */
  const stageOne = useCallback(
    async (attachment: Attachment, file: File) => {
      try {
        const staged = await stageUpload(project.hash, file);
        setAttachments((current) =>
          current.map((a) => (a.id === attachment.id ? withStaged(a, staged) : a)),
        );
      } catch (e) {
        setAttachments((current) =>
          current.map((a) =>
            a.id === attachment.id
              ? { ...a, status: "failed" as const, error: e instanceof Error ? e.message : String(e) }
              : a,
          ),
        );
      }
    },
    [project.hash],
  );

  /**
   * What widgets in the answers need from the chat: whether the workspace
   * allows them, and a way into the composer (`sendPrompt`, "Ask AI to
   * fix"). Sending goes through the draft, so it is the same `send` as the
   * button: set the text, then send once it has landed.
   */
  const [widgetsEnabled, setWidgetsEnabled] = useState(true);
  useEffect(() => {
    if (!project.workspaceId) return;
    let live = true;
    fetchHarnessSettings(project.workspaceId).then(
      (settings) => live && setWidgetsEnabled(settings.agent.widgets?.enabled !== false),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [project.workspaceId]);
  // The queued send, once every upload has settled. Runs after the render
  // that put the staged chips in `attachments`, so `send` composes with them.
  useEffect(() => {
    if (!waitingForUploads) return;
    if ((uploads.current?.size ?? 0) > 0 || attachments.some((a) => a.status === "uploading")) return;
    setWaitingForUploads(false);
    void send();
  }, [attachments, send, uploadTick, waitingForUploads]);
  // A queued send belongs to the thread it was queued on.
  useEffectOnChange(() => setWaitingForUploads(false), [threadId]);

  const sendAfterDraft = useRef(false);
  useEffect(() => {
    if (!sendAfterDraft.current) return;
    sendAfterDraft.current = false;
    void send();
  }, [draft, send]);
  const widgetHost = useMemo<WidgetHost>(
    () => ({
      enabled: widgetsEnabled,
      insert: (text) => {
        setDraft(text);
        requestAnimationFrame(() => draftRef.current?.focus({ preventScroll: true }));
      },
      send: (text) => {
        sendAfterDraft.current = true;
        setDraft(text);
      },
    }),
    [widgetsEnabled],
  );

  const addFiles = useCallback(
    async (list: ArrayLike<File> | null) => {
      if (!list?.length) return;
      const picked = Array.from(list);

      // Tracked from the first read, so a send pressed before the chips even
      // appear still waits for these files.
      await uploads.current!.track(
        (async () => {
          const staged = await Promise.all(
            picked.map((file, i) => readAttachment(file, `${Date.now()}-${i}-${file.name}`)),
          );
          setAttachments((current) => [...current, ...staged]);

          await Promise.all(staged.map((attachment, i) => stageOne(attachment, picked[i]!)));
        })(),
      );
    },
    [stageOne],
  );

  // Once per reference: a second run of the effect must not attach it again.
  const addedReference = useRef<BrowserReference | null>(null);
  useEffect(() => {
    if (!browserRef || addedReference.current === browserRef) return;
    addedReference.current = browserRef;
    // The page is in the picture; fetching its address again would add nothing, and fails on localhost.
    for (const url of findLinks(browserRef.text)) dismissedLinks.current.add(url);
    setDraft((current) => (current.trim() ? `${current}\n\n${browserRef.text}` : browserRef.text));
    void addFiles([browserRef.file]);
    requestAnimationFrame(() => draftRef.current?.focus({ preventScroll: true }));
  }, [addFiles, browserRef]);

  /**
   * Swaps a chip for an edited copy of its file, in the same place.
   *
   * The old staged upload is dropped as the new one goes up: the edit is what
   * the person means to send, and the original is a click away in their own
   * files if they change their mind.
   */
  const replaceAttachment = useCallback(
    async (id: string, oldUploadId: string | null, file: File) => {
      const next = await readAttachment(file, `${Date.now()}-edit-${file.name}`);
      // If the chip was removed while the editor was open, the edit is still
      // wanted, so it arrives as a new attachment rather than vanishing.
      setAttachments((current) =>
        current.some((a) => a.id === id)
          ? current.map((a) => (a.id === id ? next : a))
          : [...current, next],
      );
      // A task's own file is the task's still: the edit is a copy beside it.
      if (oldUploadId && !isTaskUpload({ id })) void discardUpload(project.hash, oldUploadId);
      await stageOne(next, file);
    },
    [project.hash, stageOne],
  );

  /**
   * Files dragged in from the desktop, anywhere over the panel.
   *
   * A depth count rather than a flag: dragenter and dragleave fire for every
   * child the pointer crosses, so a flag would flicker the overlay off each
   * time it passed over a message. Only drags carrying files count -- text
   * or a link dragged within the page is left to its usual handling.
   */
  const [dragging, setDragging] = useState<"upload" | "mention" | false>(false);
  const dragDepth = useRef(0);
  // A row dragged out of the sidebar's Resources counts too: it is attached
  // as a copy, the same as a file from the desktop.
  const carriesFiles = (e: DragEvent) => e.dataTransfer.types.includes("Files") || carriesResource(e.dataTransfer);
  // Rows dragged out of the project's file tree are already in the
  // workspace, so they are not uploaded: they become `@` mentions, the same
  // as picking them from the `@` menu.
  const carriesTreePaths = (e: DragEvent) => e.dataTransfer.types.includes(TREE_DRAG_TYPE);
  const dragKind = (e: DragEvent): "upload" | "mention" | null =>
    carriesTreePaths(e) ? "mention" : carriesFiles(e) ? "upload" : null;

  /**
   * A Resources file dropped on the chat: fetched as a `File` and attached
   * through `addFiles`, so it is staged, inlined and shown exactly as a
   * desktop file would be. A folder, or a fetch that fails, leaves a failed
   * chip that says why rather than nothing at all.
   */
  const addResource = useCallback(
    async (payload: ResourceDragPayload) => {
      const failed = (error: string) =>
        setAttachments((current) => [
          ...current,
          {
            id: `${Date.now()}-resource-${payload.name}`,
            name: payload.name,
            size: 0,
            type: "",
            text: null,
            uploadId: null,
            status: "failed" as const,
            error,
          },
        ]);
      if (payload.kind === "folder") return failed("drop files, not folders, into the chat");
      try {
        await addFiles([await resourceAsFile(payload)]);
      } catch (e) {
        failed(e instanceof Error ? e.message : String(e));
      }
    },
    [addFiles],
  );

  /**
   * Drops a chip, and the staged file with it.
   *
   * Best-effort on the server side: an orphan in staging expires on its own,
   * and failing the click over it would be worse than leaving it.
   */
  const removeAttachment = useCallback(
    (id: string) => {
      setAttachments((current) => {
        const going = current.find((a) => a.id === id);
        // A task's file stays staged: the task still names it.
        if (going?.uploadId && !isTaskUpload(going)) void discardUpload(project.hash, going.uploadId);
        // A link taken off stays off, though it is still in the draft.
        if (going?.url) dismissedLinks.current.add(going.url);
        return current.filter((a) => a.id !== id);
      });
    },
    [project.hash],
  );

  /**
   * Links in the draft, read for the model: each one the person types or
   * pastes becomes a chip, and the server fetches it (`stageLink`, public
   * addresses only) and reads it like a dropped file -- a page, a PDF, a
   * spreadsheet. The model then has the page whichever harness answers,
   * web tool or not. A chip removed is never offered again for that link.
   *
   * Debounced, so a link half-typed is not fetched; a paste settles at once.
   */
  const dismissedLinks = useRef(new Set<string>());
  const linkDelay = useRef(900);
  useEffect(() => {
    const wanted = findLinks(draft).filter(
      (url) => !dismissedLinks.current.has(url) && !attachments.some((a) => a.url === url),
    );
    if (wanted.length === 0) return;
    const timer = setTimeout(() => {
      const chips: Attachment[] = wanted.map((url) => ({
        id: `link-${Date.now()}-${url}`,
        name: linkLabel(url),
        size: 0,
        type: "text/html",
        text: null,
        uploadId: null,
        status: "uploading",
        url,
      }));
      setAttachments((current) => [...current, ...chips.filter((c) => !current.some((a) => a.url === c.url))]);
      for (const chip of chips) {
        stageLink(project.hash, chip.url!).then(
          (staged) => setAttachments((current) => current.map((a) => (a.id === chip.id ? withStaged(a, staged) : a))),
          (e: unknown) =>
            setAttachments((current) =>
              current.map((a) =>
                a.id === chip.id ? { ...a, status: "failed" as const, error: e instanceof Error ? e.message : String(e) } : a,
              ),
            ),
        );
      }
    }, linkDelay.current);
    linkDelay.current = 900;
    return () => clearTimeout(timer);
  }, [attachments, draft, project.hash]);

  /**
   * Stops the turn in flight.
   *
   * The command is a request, not the end: the loop unwinds between tool
   * calls and closes the turn itself with `stopReason: "cancelled"`, which
   * is what clears `running` here. Nothing is faked locally in the meantime.
   */
  const cancel = useCallback(async () => {
    const client = clientRef.current;
    if (!client || !threadId || cancelling) return;
    setCancelling(true);
    setError(null);
    try {
      await client.dispatch({ type: "thread.cancel", threadId });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCancelling(false);
    }
  }, [cancelling, threadId]);

  /**
   * `/btw`: a side question about the thread, answered once from its
   * transcript on the thread's own harness. The agent is not interrupted and
   * never sees it; the answer is a card above the box, until dismissed.
   */
  const ask = useCallback(async (question: string) => {
    const client = clientRef.current;
    if (!client || !threadId) return;
    const id = crypto.randomUUID();
    setAsides((current) => [...current, { id, question }]);
    setError(null);
    replaceDraft("", 0);
    try {
      await client.dispatch({ type: "thread.aside", threadId, asideId: id, question });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setAsides((current) => current.map((aside) => (aside.id === id ? { ...aside, error: message } : aside)));
    }
  }, [threadId]);

  /**
   * Enter while the agent works: the message steers the turn in flight
   * instead of waiting for it. Text only -- files go with a message of their
   * own -- and a turn that ended meanwhile takes it as an ordinary send.
   */
  const steer = useCallback(async () => {
    const client = clientRef.current;
    const text = draft.trim();
    if (!client || !threadId || sending || !text) return;
    if (attachments.length > 0 || reference) {
      setError("Files and code references go with your next message: send them once the agent has finished, or remove them to steer.");
      return;
    }
    syncRef.current?.discard();
    setSending(true);
    setError(null);
    setDraft("");
    history.current = idleCursor;
    steersSent.current.add(text);
    try {
      await client.dispatch({ type: "thread.steer", threadId, text });
      scrollToEnd();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setDraft(draft);
      if (/no turn in progress/.test(message)) {
        // The turn ended between the keypress and the server: it is a send.
        setSending(false);
        setSendNext(true);
        return;
      }
      setError(message);
    } finally {
      setSending(false);
    }
  }, [attachments.length, draft, reference, scrollToEnd, sending, threadId]);

  useEffect(() => {
    if (!sendNext || running || sending) return;
    setSendNext(false);
    void send();
  }, [running, send, sendNext, sending]);

  /** Ctrl/Cmd+Enter while the agent works: stop it, and send this instead. */
  const stopAndSend = useCallback(() => {
    if (!draft.trim() && attachments.length === 0) return;
    setSendNext(true);
    void cancel();
  }, [attachments.length, cancel, draft]);

  /**
   * A steer this tab sent that the agent never read -- the turn was stopped
   * first -- comes back into the box, so stopping loses nothing typed. Only
   * here, where it was typed: every tab doing it would type it twice.
   */
  const steersSent = useRef(new Set<string>());
  const steerStatus = useRef(new Map<string, SteerPart["status"]>());
  useEffect(() => {
    for (const message of messages) {
      for (const part of message.parts) {
        if (part.kind !== "steer") continue;
        const before = steerStatus.current.get(part.messageId);
        steerStatus.current.set(part.messageId, part.status);
        if (before !== part.status && part.status === "dropped" && steersSent.current.delete(part.text)) {
          setDraft((current) => (current.trim() ? `${part.text}\n\n${current}` : part.text));
        }
      }
    }
  }, [messages]);

  /**
   * `/export-chat`: this session, its tool calls, context and subagents, as
   * a Markdown file to debug the harness with. Works while the agent runs:
   * the file is the log as it stands.
   */
  const [exporting, setExporting] = useState(false);
  const exportChat = useCallback(async () => {
    if (!threadId || exporting) return;
    setExporting(true);
    setError(null);
    try {
      await downloadChatExport(project.hash, threadId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  }, [exporting, project.hash, threadId]);

  /**
   * `/fresh`: the session's context emptied, nothing carried over -- no
   * summary, no brief. The chat stays on screen above a "context cleared"
   * rule; the agent's next turn opens a new session on the same harness
   * and model, and sees only what comes after it.
   */
  const freshContext = useCallback(async () => {
    const client = clientRef.current;
    if (!client || !threadId) return;
    setError(null);
    try {
      await client.dispatch({ type: "thread.clear_context", threadId });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [threadId]);

  /**
   * `/settle`: this session settled -- in a project, its work committed and
   * merged into the base branch, as the sidebar's Settle does; in a session
   * workspace, marked settled -- and the next one started in the same
   * project, opening on this one's harness and model. A merge conflict
   * stops it before anything new is made.
   */
  const [settling, setSettling] = useState(false);
  const settleAndContinue = useCallback(async () => {
    const client = clientRef.current;
    if (!client || !threadId || settling) return;
    const sessionWorkspace = project.workspaceKind === "session";
    if (!sessionWorkspace && !session?.hash) return;
    setSettling(true);
    setError(null);
    // What the next session's composer opens on (`model-preference.ts`).
    const remember = (projectId: string) => {
      rememberLastProvider(projectId, provider);
      if (activeModel) rememberLastModel(cli ? `${projectId}:${provider}` : projectId, activeModel);
    };
    try {
      if (sessionWorkspace) {
        if (!project.workspaceId) throw new Error("This session's workspace is not known yet.");
        await settleWorkspaceSession(project.hash);
        const created = await createProject({ workspaceId: project.workspaceId, name: NEW_SESSION_NAME });
        remember(created.projectId);
        invalidate(qk.sessions.all);
        if (project.workspaceHash) transitionRouter.push(projectHref(project.workspaceHash, "project", created.hash));
        return;
      }
      await settleProjectSession(project.hash, session!.hash);
      remember(project.id);
      const created = await startProjectSession(client, project, {
        baseBranch: project.defaultBranch ?? session?.baseBranch ?? null,
      });
      invalidate(qk.sessions.all, qk.git.all);
      if (project.workspaceHash) transitionRouter.push(projectHref(project.workspaceHash, "project", project.hash, created.hash));
    } catch (e) {
      setError(
        e instanceof SettleConflictError
          ? `Not settled: merging into ${e.baseBranch ?? "the base branch"} conflicts in ${e.conflicts.join(", ")}. Resolve it, then settle again.`
          : e instanceof Error
            ? e.message
            : String(e),
      );
    } finally {
      setSettling(false);
    }
  }, [threadId, settling, project, session, provider, activeModel, cli, invalidate, transitionRouter]);

  /** What Enter and the arrow button do with the box. */
  const submit = useCallback(() => {
    const question = asideQuestion(draft);
    const goal = runGoal(draft);
    if (goal && !runBlocker) void startRun(goal);
    else if (untilDone && !runBlocker && !question && !draft.startsWith("/") && draft.trim()) void startRun(draft);
    else if (isExportChat(draft)) {
      replaceDraft("", 0);
      void exportChat();
    } else if (isBareCommand(draft, "fresh") && threadId && !running) {
      replaceDraft("", 0);
      void freshContext();
    } else if (isBareCommand(draft, "list") && project.workspaceHash) {
      replaceDraft("", 0);
      void listPlanned();
    } else if (isBareCommand(draft, "queue") && project.workspaceHash && threadId) {
      replaceDraft("", 0);
      openQueue();
    } else if (isBareCommand(draft, "settle") && threadId && !running) {
      replaceDraft("", 0);
      void settleAndContinue();
    } else if (question) void ask(question);
    else if (running) void steer();
    else void send();
  }, [ask, draft, exportChat, freshContext, listPlanned, openQueue, project.workspaceHash, runBlocker, running, send, settleAndContinue, startRun, steer, threadId, untilDone]);

  /**
   * Compact and Hand off (solution §5.3), for a thread on OMP between
   * turns. Requests too: the divider lands from the log when OMP has made
   * it, and `compacting` says it is under way until then.
   */
  const ompThread = boundProvider === "omp" || messages.some((m) => m.provider === "omp");
  // Bound by a turn, whoever sent it: a send from another tab binds the
  // thread without this composer hearing of it.
  const hasRun = boundProvider !== null || messages.some((m) => m.role === "assistant" && m.turnId);
  const compactThread = useCallback(
    async (method: "compact" | "handoff", focus: string) => {
      const client = clientRef.current;
      if (!client || !threadId) return;
      setError(null);
      try {
        await client.dispatch({
          type: method === "compact" ? "thread.compact" : "thread.handoff",
          threadId,
          ...(focus ? { focus } : {}),
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [threadId],
  );

  /**
   * Carries the work on in a new thread on `target` (solution §5.4). A
   * request: the server writes the brief, and the thread says where the
   * work went when `thread.handed_off` lands.
   */
  const handoffTo = useCallback(
    async (target: ProviderId) => {
      const client = clientRef.current;
      if (!client || !threadId) return;
      setError(null);
      try {
        await client.dispatch({ type: "thread.handoff_to", threadId, targetProvider: target });
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [threadId],
  );
  /**
   * Moves this session to `target` (`thread.switch_harness`): the same
   * session, its next turn on the new harness, starting from a brief of the
   * work so far. A request, as a handoff is: the transcript shows the switch
   * when `thread.harness_switched` lands.
   */
  // The reading the composer's ring shows, shared with the session card,
  // which draws it as a bar beside the chat on wide screens.
  const handoffRatio = useContextHandoffRatio();
  const contextReading = useMemo<ContextReading>(
    () => ({
      // The provider's own reading only (plan2 §1.4): a turn's usage is a
      // sum over its calls, not how full the context is.
      tokens: measuredContext?.usedTokens ?? null,
      limit: windowTokens,
      threshold: measuredWindow?.thresholdTokens ?? null,
      forceRatio: handoffRatio,
      live: measuredContext !== null,
      unknown: measuredContext?.status === "unavailable",
      cacheExpiresAt: measuredContext?.cacheExpiresAt ?? null,
      handingOver: compacting !== null || switching !== null,
      running,
      disabledReason: !hasRun
        ? "Nothing to hand over until the agent has replied."
        : running || sending
          ? "Wait for the agent to finish."
          : null,
      // Mid-turn the history is still being written: the brief would leave
      // out what the running turn adds.
      disabled: running || sending || !threadId || !hasRun,
      provider,
      modelKeyId: provider === "native" ? modelKeyId : null,
      profileId: cli ? currentProfileId : null,
    }),
    [handoffRatio, measuredContext, measuredWindow, windowTokens, compacting, switching, hasRun, running, sending, threadId, provider, modelKeyId, cli, currentProfileId],
  );
  const handover = useCallback(() => void compactThread("handoff", ""), [compactThread]);
  useEffect(() => {
    if (threadId) publishContextReading(threadId, contextReading, handover);
  }, [threadId, contextReading, handover]);
  useEffect(() => {
    if (!threadId) return;
    return () => publishContextReading(threadId, null);
  }, [threadId]);
  // For the details card of a session workspace, which is not told the thread.
  useEffect(() => {
    if (!threadId) return;
    publishProjectThread(project.id, threadId);
    return () => publishProjectThread(project.id, null);
  }, [project.id, threadId]);

  const switchHarness = useCallback(
    async (target: ProviderId) => {
      const client = clientRef.current;
      if (!client || !threadId) return;
      setError(null);
      try {
        await client.dispatch({ type: "thread.switch_harness", threadId, targetProvider: target, reason: "manual" });
        rememberLastProvider(project.id, target);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [threadId, project.id],
  );

  /**
   * Picks a subscription account. On a bound session it moves the session
   * there -- the same as switching harness, a brief of the work so far,
   * only to another account; before the first turn it is the person's
   * default for this project, which that turn will start on.
   */
  const chooseAccount = useCallback(
    async (account: AgentAccount) => {
      setError(null);
      try {
        if (boundProvider) {
          const client = clientRef.current;
          if (!client || !threadId) return;
          await client.dispatch({
            type: "thread.switch_harness",
            threadId,
            targetProvider: account.provider,
            targetProfileId: account.id,
            reason: "manual",
          });
        } else {
          await saveProjectDefaultAccount(project.hash, account.provider, account.id);
          setProjectDefaults((current) => ({ ...current, [account.provider]: account.id }));
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    },
    [boundProvider, threadId, project.hash],
  );

  /** Plan mode's go-ahead: plan mode ends, and the agent carries the plan out. */
  const runPlan = useCallback(async () => {
    await dispatchMessage("Run the plan.", [], "run");
    setPlanning(false);
  }, [dispatchMessage]);

  /** Answers a choice card (`thread.choice_reply`); the card goes when `agent.choice_resolved` lands. */
  const replyChoice = useCallback(
    async (
      requestId: string,
      optionId: string,
      { model, at, provider: harness }: { model?: string; at?: string; provider?: ProviderId },
    ) => {
      const client = clientRef.current;
      if (!client || !threadId) throw new Error("not connected");
      await client.dispatch({
        type: "thread.choice_reply",
        threadId,
        requestId,
        optionId,
        ...(model ? { model } : {}),
        ...(at ? { at } : {}),
      });
      // The composer opens on it once the session is on that harness.
      if (model && (harness === "claude" || harness === "codex")) rememberLastModel(`${project.id}:${harness}`, model);
    },
    [threadId, project.id],
  );

  /** Moves the scheduled continue to another time, or with null cancels it. */
  const updateResume = useCallback(
    async (resumeId: string, at: string | null) => {
      const client = clientRef.current;
      if (!client || !threadId) throw new Error("not connected");
      await client.dispatch({ type: "thread.resume_update", threadId, resumeId, at });
    },
    [threadId],
  );

  // The new thread is in the project's sessions now.
  const continuedInId = continuedIn?.threadId ?? null;
  useEffect(() => {
    if (continuedInId) invalidate(qk.sessions.list(project.hash));
  }, [continuedInId, invalidate, project.hash]);
  const threadHref = useCallback(
    (hash: string) => (project.workspaceHash ? projectHref(project.workspaceHash, "project", project.hash, hash) : null),
    [project.workspaceHash, project.hash],
  );
  const providerLabel = (id: string) => providers.cards?.[id as ProviderId]?.label ?? id;

  /**
   * Answers a CLI's permission prompt.
   *
   * Like `cancel`, a request rather than a local change: the card stays
   * until the stream records `agent.permission_resolved`, which is the CLI
   * confirming it heard the answer. A prompt answered from another tab
   * disappears here the same way.
   */
  const replyPermission = useCallback(
    async (
      requestId: string,
      behavior: "allow" | "deny",
      message?: string,
      scope?: "once" | "session",
    ) => {
      const client = clientRef.current;
      if (!client || !threadId) throw new Error("not connected");
      await client.dispatch({
        type: "thread.permission_reply",
        threadId,
        requestId,
        behavior,
        ...(message ? { message } : {}),
        ...(scope ? { scope } : {}),
      });
    },
    [threadId],
  );


  /**
   * What the open menu lists, each row with what picking it does.
   *
   * A command that takes a value is a step, not an action: picking `/model`
   * types `/model ` and the same menu lists the models. Everything else runs
   * and empties the box -- a command is never sent to the agent.
   */
  const menuItems: { row: MenuRow; pick: () => void }[] = (() => {
    if (!menu) return [];
    if (menu.kind === "agent") {
      const { args } = menu;
      const named = namedModels(args);
      const pickModel = (model: string | null) => {
        const next = pickAgentModel(draft, args, model);
        replaceDraft(next.text, next.caret);
      };
      const option = args.name === "reviewer" ? "fix" : "implement";
      const rows: { row: MenuRow; pick: () => void }[] = [
        {
          row: { key: "done", icon: <CheckIcon className="text-muted-foreground size-4 shrink-0" />, label: "Done", detail: args.before.length ? args.before.join(", ") : "Let UCCH choose" },
          pick: () => {
            const next = closeAgentArgs(draft, args);
            replaceDraft(next.text, next.caret);
          },
        },
      ];
      if (args.before.length === 0) {
        rows.push({
          row: { key: "auto", icon: <SparklesIcon className="text-muted-foreground size-4 shrink-0" />, label: "Auto (best available)", detail: args.name === "reviewer" ? "A different vendor from the author" : "The widest spread of vendors" },
          pick: () => pickModel(null),
        });
      }
      if (!named.has(SAME_MODEL)) {
        rows.push({
          row: { key: SAME_MODEL, icon: <BotIcon className="text-muted-foreground size-4 shrink-0" />, label: "Same as this session", detail: activeModel ? bareModelId(activeModel) : undefined },
          pick: () => pickModel(SAME_MODEL),
        });
      }
      if (!named.has(option)) {
        rows.push({
          row: {
            key: option,
            icon: <ListChecksIcon className="text-muted-foreground size-4 shrink-0" />,
            label: option,
            detail: option === "fix" ? "Fix what the review finds, then review once more" : "Carry the conclusion out once the council has met",
          },
          pick: () => pickModel(option),
        });
      }
      const room = args.before.filter((t) => !["fix", "implement"].includes(t.toLowerCase())).length < AGENT_MENTION_MAX[args.name];
      const models = room
        ? matchOptions(reviewModels.length ? reviewModels : catalogue.map((m) => ({ id: m.id, label: m.name })), args.query, (m) => `${m.label} ${m.id}`)
            .filter((m) => !named.has(m.id.toLowerCase()))
            .slice(0, 50)
        : [];
      const typed = args.query.trim();
      return [
        ...rows.filter((r) => !typed || r.row.key === "done" || `${r.row.label}`.toLowerCase().includes(typed.toLowerCase())),
        ...models.map((m) => ({
          row: { key: `model:${m.id}`, icon: <BrainIcon className="text-muted-foreground size-4 shrink-0" />, label: m.label, detail: m.id },
          pick: () => pickModel(m.id),
        })),
      ];
    }
    if (menu.kind === "pull") {
      const { mention } = menu;
      return pullResults.map((pull) => ({
        row: {
          key: `pull:${pull.number}`,
          icon: <PullStateIcon state={pull.state} draft={pull.draft} className="size-4 shrink-0" />,
          label: `#${pull.number} ${pull.title}`,
          detail: `${pull.head} → ${pull.base}`,
        },
        pick: () => {
          const el = draftRef.current;
          if (!el) return;
          const next = insertPullMention(draft, mention, el.selectionStart, pull.number);
          replaceDraft(next.text, next.caret);
        },
      }));
    }
    if (menu.kind === "mention") {
      const { mention } = menu;
      const agents = matchAgentMentions(mention.query).map((agent) => ({
        row: {
          key: `agent:${agent.name}`,
          icon: agent.name === "reviewer" ? <SearchCheckIcon className="text-muted-foreground size-4 shrink-0" /> : <UsersIcon className="text-muted-foreground size-4 shrink-0" />,
          label: agent.label,
          detail: agent.description,
        },
        pick: () => {
          const el = draftRef.current;
          if (!el) return;
          const next = insertAgentMention(draft, mention, el.selectionStart, agent.name);
          replaceDraft(next.text, next.caret);
        },
      }));
      return [...agents, ...mentionResults.map((entry) => ({
        row: {
          key: entry.path,
          icon: <FileTypeIcon name={entry.name} kind={entry.kind} />,
          label: entry.name,
          detail: dirname(entry.path),
          detailRtl: true,
        },
        pick: () => {
          const el = draftRef.current;
          if (!el) return;
          const next = insertMention(draft, mention, el.selectionStart, entry);
          replaceDraft(next.text, next.caret);
        },
      }))];
    }

    const { slash } = menu;
    const done = () => replaceDraft("", 0);
    const icon = (Icon: typeof BotIcon) => <Icon className="text-muted-foreground size-4 shrink-0" />;
    if (slash.arg === null) {
      return matchCommands(SLASH_COMMANDS, slash.name)
        .filter((command) => command.takesArg !== "effort" || effortLevels)
        .map((command) => {
          const step = () => replaceDraft(`/${command.name} `, command.name.length + 2);
          const row = { key: command.name, label: `/${command.name}`, detail: command.description };
          switch (command.name) {
            case "reviewer":
            case "council":
              // Never sent as a slash: it becomes the `@` mention, in front of the message.
              return {
                row: { ...row, icon: icon(command.name === "reviewer" ? SearchCheckIcon : UsersIcon) },
                pick: () => {
                  const head = `@${command.name}(`;
                  replaceDraft(`${head}) `, head.length);
                },
              };
            case "plan":
              return {
                row: { ...row, icon: icon(ListChecksIcon), detail: `Plan mode is ${planning ? "on" : "off"}` },
                pick: () => (done(), togglePlanning()),
              };
            case "research":
              return {
                row: { ...row, icon: icon(TelescopeIcon), detail: `Research is ${research ? "on" : "off"}` },
                pick: () => (done(), toggleMode("research")),
              };
            case "documentation":
              return {
                row: {
                  ...row,
                  icon: icon(FileTextIcon),
                  detail: `Documentation is ${documentation ? "on" : "off"}`,
                },
                pick: () => (done(), toggleMode("documentation")),
              };
            case "design":
              return {
                row: { ...row, icon: icon(PaletteIcon), detail: `Designer mode is ${designOn ? "on" : "off"}` },
                pick: () => (done(), toggleDesign()),
              };
            case "attach":
              return { row: { ...row, icon: icon(PaperclipIcon) }, pick: () => (done(), fileRef.current?.click()) };
            case "harness":
              return boundProvider && running
                ? {
                    row: { ...row, icon: icon(BotIcon), disabled: true, detail: "Wait for the agent to finish" },
                    pick: () => {},
                  }
                : {
                    row: { ...row, icon: icon(BotIcon), ...(boundProvider ? { detail: "Switch this session, with a brief of the work so far" } : {}) },
                    pick: step,
                  };
            case "effort":
              return { row: { ...row, icon: icon(GaugeIcon) }, pick: step };
            case "compact":
            case "handoff": {
              const Icon = command.name === "compact" ? FoldVerticalIcon : HandIcon;
              // Disabled rather than hidden, as /harness is: why not is
              // worth saying. A handover works on any harness; compacting
              // is OMP's own.
              const why = !(command.name === "handoff" ? hasRun : ompThread)
                ? command.name === "handoff"
                  ? "Only on a thread that has run"
                  : "Only on a Default thread that has run"
                : running
                  ? "Wait for the agent to finish"
                  : null;
              return why
                ? { row: { ...row, icon: icon(Icon), disabled: true, detail: why }, pick: () => {} }
                : { row: { ...row, icon: icon(Icon) }, pick: step };
            }
            case "continue": {
              const why = !hasRun
                ? "Only on a thread that has run"
                : running
                  ? "Wait for the agent to finish"
                  : null;
              return why
                ? { row: { ...row, icon: icon(ArrowRightLeftIcon), disabled: true, detail: why }, pick: () => {} }
                : { row: { ...row, icon: icon(ArrowRightLeftIcon) }, pick: step };
            }
            case "btw":
              return { row: { ...row, icon: icon(MessageCircleQuestionIcon) }, pick: step };
            case "run":
              return runBlocker
                ? { row: { ...row, icon: icon(RepeatIcon), disabled: true, detail: runBlocker }, pick: () => {} }
                : { row: { ...row, icon: icon(RepeatIcon) }, pick: step };
            case "fresh": {
              const why = !hasRun ? "Only on a thread that has run" : running ? "Wait for the agent to finish" : null;
              return why
                ? { row: { ...row, icon: icon(EraserIcon), disabled: true, detail: why }, pick: () => {} }
                : { row: { ...row, icon: icon(EraserIcon) }, pick: () => (done(), void freshContext()) };
            }
            case "queue":
              return !project.workspaceHash || !threadId
                ? { row: { ...row, icon: icon(ListOrderedIcon), disabled: true, detail: "Only in a workspace's project session" }, pick: () => {} }
                : { row: { ...row, icon: icon(ListOrderedIcon) }, pick: () => (done(), openQueue()) };
            case "list":
              return !project.workspaceHash
                ? { row: { ...row, icon: icon(ListTodoIcon), disabled: true, detail: "Only in a workspace's project" }, pick: () => {} }
                : { row: { ...row, icon: icon(ListTodoIcon) }, pick: () => (done(), void listPlanned()) };
            case "settle": {
              const why = !threadId
                ? "Only in a session"
                : running
                  ? "Wait for the agent to finish"
                  : project.workspaceKind !== "session" && !session?.hash
                    ? "Only in a session"
                    : settling
                      ? "Settling…"
                      : null;
              return why
                ? { row: { ...row, icon: icon(CircleCheckBigIcon), disabled: true, detail: why }, pick: () => {} }
                : {
                    row: {
                      ...row,
                      icon: icon(CircleCheckBigIcon),
                      // Settling a session with no branch of its own removes it: there is nothing to merge.
                      detail:
                        project.workspaceKind !== "session" && !session?.branch
                          ? `Removes this session (no branch to merge) · next on ${providerLabel(provider)}`
                          : `Merges into ${project.defaultBranch ?? "the base branch"} · next on ${providerLabel(provider)}`,
                    },
                    pick: () => (done(), void settleAndContinue()),
                  };
            }
            case "export-chat":
              return !threadId
                ? { row: { ...row, icon: icon(DownloadIcon), disabled: true, detail: "Only in a session" }, pick: () => {} }
                : {
                    row: { ...row, icon: icon(DownloadIcon), ...(exporting ? { detail: "Exporting…" } : {}) },
                    pick: () => (done(), void exportChat()),
                  };
            default:
              return { row: { ...row, icon: icon(BrainIcon) }, pick: step };
          }
        });
    }

    switch (SLASH_COMMANDS.find((c) => c.name === slash.name)?.takesArg) {
      case "model":
        return matchOptions(catalogue, slash.arg, (m) => `${m.name} ${m.id}`)
          .slice(0, 50)
          .map((m) => ({
            row: { key: m.id, icon: icon(BrainIcon), label: m.name, detail: m.provider, current: m.id === activeModel },
            pick: () => (done(), chooseModel(m.id)),
          }));
      case "effort":
        return matchOptions(effortLevels ?? [], slash.arg, (e) => describeEffort(e, offMeans).label).map((e) => {
          const { label, hint } = describeEffort(e, offMeans);
          return {
            row: { key: e, icon: icon(GaugeIcon), label, detail: hint, current: e === sentEffort },
            pick: () => (done(), setEffort(e)),
          };
        });
      case "question": {
        const question = slash.arg.trim();
        return [
          {
            row: {
              key: "btw",
              icon: icon(MessageCircleQuestionIcon),
              label: "Ask on the side",
              detail: question ? (running ? "The agent keeps working, and never sees it" : "Answered once, kept out of the conversation") : "Type your question",
              disabled: !question,
            },
            pick: () => {
              if (question) void ask(question);
            },
          },
        ];
      }
      case "goal": {
        const goal = slash.arg.trim();
        return [
          {
            row: {
              key: "run",
              icon: icon(RepeatIcon),
              label: "Keep going until done",
              detail: runBlocker ?? (goal ? "Plans a feature list, then works through it session by session" : "Type the goal"),
              disabled: Boolean(runBlocker) || !goal,
            },
            pick: () => {
              if (goal && !runBlocker) void startRun(goal);
            },
          },
        ];
      }
      case "focus": {
        const method = slash.name === "handoff" ? "handoff" : "compact";
        if (!(method === "handoff" ? hasRun : ompThread) || running) return [];
        const focus = slash.arg.trim();
        return [
          {
            row: {
              key: method,
              icon: icon(method === "compact" ? FoldVerticalIcon : HandIcon),
              label: method === "compact" ? "Compact now" : "Hand over now",
              detail: focus ? `Keeping: ${focus}` : "Type what to keep, or pick to go on",
            },
            pick: () => (done(), void compactThread(method, focus)),
          },
        ];
      }
      case "target":
        if (!hasRun || running) return [];
        return matchOptions(Object.values(providers.cards ?? {}), slash.arg, (card) => card.label).map((card) => {
          const blocker = providerBlocker(card);
          return {
            row: {
              key: card.id,
              icon: icon(ArrowRightLeftIcon),
              label: `Continue in ${card.label}`,
              detail: blocker ?? "A new thread, from a brief of this one",
              disabled: blocker !== null,
            },
            pick: () => {
              if (blocker) return;
              done();
              void handoffTo(card.id);
            },
          };
        });
      case "harness":
        if (boundProvider && running) return [];
        return matchOptions(Object.values(providers.cards ?? {}), slash.arg, (card) => card.label).map((card) => {
          const blocker = providerBlocker(card);
          // On a session that has run, picking another switches it.
          const switches = boundProvider !== null && card.id !== boundProvider;
          return {
            row: {
              key: card.id,
              icon: <HarnessIcon harness={card.id} size={16} />,
              label: switches ? `Switch to ${card.label}` : card.label,
              detail: blocker ?? (switches ? "Same session, from a brief of the work so far" : undefined),
              disabled: blocker !== null,
              current: card.id === provider,
            },
            pick: () => {
              if (blocker) return;
              done();
              if (switches) void switchHarness(card.id);
              else if (!boundProvider) chooseProvider(card.id);
            },
          };
        });
      default:
        return [];
    }
  })();

  /** A conversation with nothing in it yet: the opening screen. */
  const empty = historyLoaded && !backfilling && messages.length === 0 && !active && prompts.length === 0;

  /**
   * The composer floats over the thread; its height, as `--composer-h` on the
   * panel, is the thread's bottom padding and the scroll button's offset. A
   * thread read to the end stays at the end as the box grows.
   */
  const composerWrapRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const wrap = composerWrapRef.current;
    const panel = panelRef.current;
    if (!wrap || !panel) return;
    const measure = () => {
      const list = listRef.current;
      const atEnd = list ? list.scrollHeight - list.scrollTop - list.clientHeight < 4 : false;
      // In the flow (an empty thread's centred box) it takes its own room.
      const floating = getComputedStyle(wrap).position === "absolute";
      panel.style.setProperty("--composer-h", `${floating ? wrap.offsetHeight : 0}px`);
      if (list && atEnd) list.scrollTop = list.scrollHeight;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [empty, detail]);

  return (
    // `@container`, not viewport breakpoints: the chat is a panel, not the
    // window. The file tree opens beside it and the sidebar collapses, so it
    // can be phone-narrow on a desktop -- and everything inside sizes against
    // this box rather than against a screen it may only have a third of.
    <div
      ref={panelRef}
      data-chat-panel=""
      className="@container relative flex min-h-0 flex-1 flex-col"
      onDragEnter={(e) => {
        const kind = dragKind(e);
        if (!kind) return;
        e.preventDefault();
        dragDepth.current += 1;
        setDragging(kind);
      }}
      onDragOver={(e) => {
        if (!dragKind(e)) return;
        // Without this the browser opens the file instead of dropping it here.
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(e) => {
        if (!dragKind(e)) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(e) => {
        const kind = dragKind(e);
        if (!kind) return;
        e.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        if (kind === "mention") {
          const paths = e.dataTransfer.getData(TREE_DRAG_TYPE).split("\n").filter(Boolean);
          const folders = new Set(mentionEntries.filter((entry) => entry.kind === "folder").map((entry) => entry.path));
          const entries = paths.map((path) => ({ path, kind: folders.has(path) ? ("folder" as const) : ("file" as const) }));
          const box = draftRef.current;
          const next = insertDroppedMentions(draft, box?.selectionStart ?? draft.length, entries);
          history.current = idleCursor;
          setDraft(next.text);
          // Back in the box with the caret after the mentions, ready to type.
          requestAnimationFrame(() => {
            const el = draftRef.current;
            if (!el) return;
            el.focus();
            el.setSelectionRange(next.caret, next.caret);
          });
          return;
        }
        const resource = readResourceDrag(e.dataTransfer);
        if (resource) void addResource(resource);
        else void addFiles(e.dataTransfer.files);
      }}
    >
      <ProjectDevices key={project.hash} project={project} threadId={threadId ?? undefined} running={running || sending} openFile={openFile} workspaces={workspaces} />
      {/* Over everything, and deaf to the pointer so the drag events keep
          landing on the panel underneath rather than on the overlay. */}
      {dragging && (
        <div className="bg-background/80 pointer-events-none absolute inset-0 z-50 flex p-3 backdrop-blur-sm @md:p-4">
          <div className="border-primary bg-primary/5 text-primary flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed">
            {dragging === "mention" ? (
              <>
                <AtSignIcon className="size-8" />
                <p className="text-base font-medium">Mention in Message</p>
              </>
            ) : (
              <>
                <UploadIcon className="size-8" />
                <p className="text-base font-medium">Upload File Here</p>
              </>
            )}
          </div>
        </div>
      )}
      {/* `relative` for the button below, which floats over the thread's
          floor rather than taking a row of its own. */}
      {/* A conversation not yet begun has nothing to read, so on a wide
          panel the greeting and the box gather in the middle instead of
          leaving the box on the floor under an empty page: auto margins on
          the two of them, since the panel is the container and its own
          `@2xl:` classes would never match. */}
      <div className={cn("relative min-h-0 flex-1", empty && "@2xl:mt-auto @2xl:flex-none")}>
        <div
          ref={listRef}
          onScroll={noteScroll}
          className={cn(
            // Clipped sideways: the column glides past its edge as a side panel opens.
            "h-full overflow-x-hidden overflow-y-auto p-3 @md:p-4",
            // Older messages are added above by hand (`useMessageWindow`); both would move it twice.
            firstDrawn > 0 && "[overflow-anchor:none]",
            // Room under the last line for the floating composer.
            !empty && "pb-[calc(var(--composer-h,0px)+0.75rem)] @md:pb-[calc(var(--composer-h,0px)+1rem)]",
            empty && "@2xl:h-auto",
          )}
        >
          <div data-page-column="" className="mx-auto flex max-w-3xl flex-col gap-3 @md:gap-4">
            {/* With the first message, so it does not push down what is being read. */}
            {continuedFrom && firstDrawn === 0 && (
              <HandoffRow
                direction="from"
                href={threadHref(continuedFrom.hash)}
                label={continuedFrom.limit ? "Continued from a thread that hit its usage limit" : "Continued from an earlier thread"}
              />
            )}
            {session?.parentThreadId && !detail && (
              <>
                <HandoffRow
                  direction="from"
                  href={parentSession ? threadHref(parentSession.hash) : null}
                  label="A subagent's session: its final answer went back to the session that started it"
                />
                {subagentTask && firstDrawn === 0 && (
                  <div className="flex justify-center" data-testid="subagent-session-actions">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={running || sending || !threadId}
                      onClick={() => void rerun()}
                      title="Send this subagent its task again. The new answer stays in this session; it does not go back to the parent."
                    >
                      <RotateCcwIcon />
                      Rerun the task
                    </Button>
                  </div>
                )}
              </>
            )}
            {detail ? (
              <SubagentDetail entry={detail} onBack={closeDetail} renderWork={renderSubagentWork} parentRequest={detailParentRequest}
                conversation={detailMessages.map((message, i) => <Message key={i} ref={null} message={message} hash={project.hash} onPreview={setPreviewing} rating={null} onRate={rate} neighbours={undefined} onJump={() => {}} viewMode={viewMode} />)} />
            ) : (!historyLoaded || backfilling) && messages.length === 0 ? (
              <ConversationSkeleton />
            ) : messages.length === 0 ? (
              <>
                <p className="text-muted-foreground py-8 text-center text-sm @2xl:hidden">
                  Nothing yet. Ask the agent something about this project.
                </p>
                {empty && (
                  <div className="hidden pt-4 pb-2 @2xl:block">
                    <Greeting />
                  </div>
                )}
              </>
            ) : (
              <WidgetHostProvider value={widgetHost}>
              <DeliberationHost.Provider value={deliberationHost}>
              <ChatImageHostProvider value={{ target: targetOf(project), busy: running || sending || worktreeBlocked || !threadId, send: dispatchMessage }}>
              <PullRefsProvider target={pullTarget} projectHash={project.hash}>
              {messages.slice(firstDrawn).map((message, drawn) => {
                const i = firstDrawn + drawn - origin;
                return (
                <Message
                  key={i}
                  ref={blockRef(i)}
                  anchor={message.role === "user" ? turnAnchor(i) : undefined}
                  message={message}
                  hash={project.hash}
                  onPreview={setPreviewing}
                  rating={message.turnId ? (ratings[message.turnId] ?? null) : null}
                  onRate={rate}
                  neighbours={neighbours.get(i)}
                  onJump={jumpTo}
                  viewMode={viewMode}
                  outstanding={firstDrawn + drawn === newestTurn ? outstanding : null}
                />
                );
              })}
              </PullRefsProvider>
              </ChatImageHostProvider>
              </DeliberationHost.Provider>
              </WidgetHostProvider>
            )}

            {continuedIn && (
              <HandoffRow
                direction="in"
                href={threadHref(continuedIn.hash)}
                label={`${continuedIn.limit ? "Usage limit reached. " : ""}Continued in a new thread on ${providerLabel(continuedIn.provider ?? "")}`}
              />
            )}
            {continuedIn?.briefNote && (
              <p className="text-warning text-center text-xs" data-testid="brief-note">
                {continuedIn.briefNote}
              </p>
            )}

            <div ref={endRef} />
          </div>
        </div>

        {/* The turns, down the left edge. Outside the scroll box, so it stays
            put while the thread moves; only on a panel wide enough to have a
            margin beside the column for it, so it never sits on a message. */}
        {!detail && (
          <ConversationRail
            turns={railTurns}
            activeId={activeTurn}
            onSelect={selectTurn}
            loading={backfilling || firstDrawn > 0}
            className="absolute top-1/2 left-0 z-10 hidden -translate-y-1/2 @min-[54rem]:flex"
          />
        )}

        {/* The way back down. Only once the reader has left the bottom: on
            the floor it would cover the last line of the reply and say
            nothing. Centred, floating just clear of the composer's edge. */}
        {!following && messages.length > 0 && (
          <Button
            type="button"
            size="icon"
            variant="secondary"
            onClick={() => scrollToEnd()}
            title="Scroll to the latest"
            className="absolute bottom-[calc(var(--composer-h,0px)+0.75rem)] left-1/2 z-20 size-10 -translate-x-1/2 rounded-full border shadow-md @md:size-8"
          >
            <ArrowDownIcon />
            <span className="sr-only">Scroll to the latest</span>
          </Button>
        )}
      </div>

      {/* One dialog for the panel, opened by a message tag or a composer chip.
          Mounted here rather than inside either so it is not unmounted by the
          list re-rendering underneath it. */}
      <AttachmentPreviewDialog
        hash={project.hash}
        attachment={previewing}
        onClose={() => setPreviewing(null)}
        onEdit={(source) => {
          setPreviewing(null);
          // Opened from a composer chip, the edit replaces that chip; opened
          // from a sent message, it becomes a new attachment.
          const chip = attachments.find((a) => a.uploadId && a.uploadId === source.uploadId);
          setEditing({ source, replaceId: chip?.id ?? null });
        }}
      />
      <ImageEditorDialog
        hash={project.hash}
        source={editing?.source ?? null}
        onClose={() => setEditing(null)}
        onSave={(file) => {
          if (editing?.replaceId) void replaceAttachment(editing.replaceId, editing.source.uploadId, file);
          else void addFiles([file]);
          requestAnimationFrame(() => draftRef.current?.focus({ preventScroll: true }));
        }}
      />

      {/* shrink-0: the composer keeps its height and the message list gives
          way, so a long conversation can never squeeze the box you type in. */}
      {/* The safe-area inset is what keeps the composer clear of a phone's
          home indicator, which otherwise sits on top of the send button. */}
      {detail && detailHarness && <SubagentComposer key={detailKey} agent={detail.run.agent} busy={running || sending || worktreeBlocked || !threadId}
        onSend={async text => {
          const client = clientRef.current;
          if (!client || !threadId) throw new Error("The conversation is not connected.");
          await client.dispatch({ type: "thread.send", threadId, subagentId: detail.run.id, text, provider: detailHarness });
          scrollToEnd();
        }} />}
      <div
        ref={composerWrapRef}
        hidden={Boolean(detail)}
        className={cn(
          "shrink-0 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] @md:p-4 @md:pb-[max(1rem,env(safe-area-inset-bottom))]",
          // Floating over the thread, which scrolls on underneath it: no band
          // of its own. Clicks in the margins go through to the thread.
          !empty && "pointer-events-none absolute inset-x-0 bottom-0 z-10",
          // Lifted a little above true centre, where a centred block reads as
          // centred rather than as sinking.
          empty && "@2xl:mb-auto @2xl:pb-[12vh]",
        )}
      >
        {/* As wide as the thread above it: one reading column, prose and
            composer on the same edges, so the eye never re-finds the margin. */}
        <div data-page-column="" style={composerGlassStyle(composerGlass)} className="pointer-events-auto mx-auto flex w-full max-w-3xl flex-col gap-2">
          {/* Above the box rather than inside it: it is about the turn, not
              about what is being typed, and it must not move the composer
              when it appears and goes. */}
          {/* One at a time, oldest first: the CLI blocks on each in turn,
              so answering the first is what unblocks the rest. */}
          {prompts[0] && (
            <PermissionPromptCard
              key={prompts[0].requestId}
              prompt={prompts[0]}
              onReply={replyPermission}
            />
          )}
          {active && !prompts.length && (
            <TurnProgress
              active={active}
              message={messages.findLast((m) => m.turnId === active.turnId)}
              onStop={() => void cancel()}
              stopping={cancelling}
            />
          )}
          {!active && !running && !sending && !prompts.length && (
            <AgentsProgress onStop={() => void cancel()} stopping={cancelling} />
          )}
          {compacting && (
            <p className="text-muted-foreground flex items-center gap-2 px-1 text-xs" data-testid="compacting">
              <Loader2Icon className="size-3.5 shrink-0 animate-spin" />
              {compacting === "handoff" ? "Handing off to a brief of the work so far…" : "Compacting the context…"}
            </p>
          )}
          {handingOff && (
            <p className="text-muted-foreground flex items-center gap-2 px-1 text-xs" data-testid="handing-off">
              <Loader2Icon className="size-3.5 shrink-0 animate-spin" />
              Writing a brief of the work so far for {providerLabel(handingOff)}…
            </p>
          )}
          {switching && (
            <p className="text-muted-foreground flex items-center gap-2 px-1 text-xs" data-testid="switching-harness">
              <Loader2Icon className="size-3.5 shrink-0 animate-spin" />
              {switching === boundProvider
                ? "Handing over: writing a brief of the work so far…"
                : `Switching to ${providerLabel(switching)}: writing a brief of the work so far…`}
            </p>
          )}
          {/* A limit's question: the thread's own, or one of its subagents'. */}
          {choices[0] && !prompts[0] && (
            <ChoicePromptCard
              key={choices[0].requestId}
              choice={choices[0]}
              cards={providers.cards}
              projectId={project.id}
              onReply={replyChoice}
            />
          )}
          {frozen && threadId && (
            <PausedCard reason={frozen} frozen onResumeNow={() => resumeSessionNow(project.hash, threadId).then(() => {})} />
          )}
          {/* A run's next session (`run`) is the run card's to show, not a pause. */}
          {scheduledResume?.reason && scheduledResume.reason !== "limit" && scheduledResume.reason !== "run" && threadId && !running && !sending && (
            <PausedCard
              key={scheduledResume.resumeId}
              reason={scheduledResume.reason}
              frozen={false}
              onResumeNow={() => resumeSessionNow(project.hash, threadId).then(() => {})}
              onCancel={() => updateResume(scheduledResume.resumeId, null)}
            />
          )}
          {!frozen && !scheduledResume && threadId && project.workspaceId && !running && !sending && (
            <PausedBySidebar
              workspaceId={project.workspaceId}
              threadId={threadId}
              onResumeNow={() => resumeSessionNow(project.hash, threadId).then(() => {})}
            />
          )}
          {scheduledResume && (!scheduledResume.reason || scheduledResume.reason === "limit") && !running && !sending && (
            <ResumeCard
              key={scheduledResume.resumeId}
              resume={scheduledResume}
              harness={providerLabel(scheduledResume.provider)}
              onUpdate={updateResume}
            />
          )}
          {/* The run (plan15 L1): its approval diff first, then the one
              card for what only the person can settle, then the run itself. */}
          {run?.pendingProposals[0] && threadId && (
            <RunApprovalCard
              key={run.pendingProposals[0].proposalId}
              run={run}
              proposal={run.pendingProposals[0]}
              onDecide={(approve) => decideFeatures(run.pendingProposals[0]!.proposalId, approve)}
            />
          )}
          {run && threadId && needsPersonFeatures(run).length > 0 && (
            <RunNeedsPersonCard features={needsPersonFeatures(run)} onSettle={settleFeature} />
          )}
          {run && threadId && <RunCard key={run.runId} run={run} onControl={controlRun} onExtend={extendRun} />}
          {planQuestions && planQuestions.id !== dismissedQuestions && !running && !sending && !choices[0] && !prompts[0] && (
            <PlanQuestionsCard
              key={planQuestions.id}
              questions={planQuestions.questions}
              onSubmit={(text) => dispatchMessage(text, [], "draft")}
              onDismiss={() => {
                setDismissedQuestions(planQuestions.id);
                draftRef.current?.focus({ preventScroll: true });
              }}
            />
          )}
          {planReady && !running && !sending && !choices[0] && !prompts[0] && (
            <PlanReadyCard
              onRun={runPlan}
              onRefine={() => {
                setMode(null);
                setPlanning(true);
                draftRef.current?.focus({ preventScroll: true });
              }}
            />
          )}
          {compactionError && (
            <InlineError className="text-xs">{compactionError}</InlineError>
          )}
          {/* Same place as the progress line, same reason: it is about what
              the send would do, and it goes away when the cause does --
              another model picked, or the picture removed. */}
          {vision && (
            <p className="text-muted-foreground px-1 text-xs" data-testid="vision-note">{vision}</p>
          )}
          {/* The whole box is the input, not just the textarea: the border
              and focus ring live out here so the send button reads as being
              inside the field rather than beside it. `focus-within` puts the
              ring up when the textarea inside takes focus, which is the only
              thing that ever does. */}
          {plannedList && project.workspaceHash && (
            <div className="pb-1.5">
              <PlannedTasksCard
                list={plannedList}
                workspaceHash={project.workspaceHash}
                onDismiss={() => setPlannedList(null)}
                onPick={(task) => void pickPlannedTask(task)}
                picking={pickingTask}
              />
            </div>
          )}
          {threadId && project.workspaceHash && (queueSetup || (sessionQueue && !queueDismissed)) && (
            <div className="pb-1.5">
              <TaskQueueCard
                threadId={threadId}
                workspaceHash={project.workspaceHash}
                projectHash={project.hash}
                queue={sessionQueue}
                onQueue={(next) => {
                  setSessionQueue(next);
                  if (next) setQueueSetup(false);
                }}
                setup={queueSetup}
                onClose={() => {
                  setQueueSetup(false);
                  setQueueDismissed(true);
                }}
                agent={queueAgent}
                turnRunning={running && !queueActive(sessionQueue)}
              />
            </div>
          )}
          {asides.length > 0 && (
            <div className="flex flex-col gap-1.5 pb-1.5" data-testid="aside-cards">
              {asides.map((aside) => (
                <AsideCard key={aside.id} aside={aside} onDismiss={() => setAsides((current) => current.filter((a) => a.id !== aside.id))} />
              ))}
            </div>
          )}
          {!chatAllowed ? (
            <p
              className="text-muted-foreground border-border rounded-2xl border border-dashed px-4 py-3 text-center text-sm"
              data-testid="chat-closed"
            >
              Your account may not send messages or start sessions. Ask the server&apos;s admin for chat access.
            </p>
          ) : credentialRefusal ? (
            <div
              className="border-border flex flex-col items-center gap-2 rounded-2xl border border-dashed px-4 py-3 text-center text-sm"
              data-testid="chat-no-credentials"
            >
              <p className="text-muted-foreground">{credentialRefusal}</p>
              <Button size="sm" variant="outline" render={<TransitionLink href={settingsPageHref("ai-provider")} />}>
                Set up an AI provider
              </Button>
            </div>
          ) : (
          <form
            className={cn(
              "border-border relative composer-glass focus-within:ring-ring/50 flex flex-col rounded-2xl border shadow-sm focus-within:ring-2",
              "light:border-border-strong light:shadow-raised light:rounded-[14px] light:focus-within:border-ring light:focus-within:ring-ring light:focus-within:ring-1",
              empty && "@2xl:shadow-md light:@2xl:shadow-raised",
            )}
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            {menu && (menu.kind !== "pull" || menuItems.length > 0) && (
              <ComposerMenu
                id={menuListId}
                rows={menuItems.map((item) => item.row)}
                selected={menuIndex}
                empty={
                  menu.kind === "mention"
                    ? "No matching files"
                    : menu.kind === "agent"
                      ? "No matching models"
                    : "No matching commands — Enter sends this as a message"
                }
                onHover={setMenuIndex}
                onPick={(index) => menuItems[index]?.pick()}
              />
            )}
            {attachments.some((file) => thumbKindOf(file.name)) && (
              // Images, PDFs and Word files as small previews, above the
              // chips: what you attached is shown, not just named.
              <div className="flex flex-wrap gap-2 px-3 pt-3" aria-label="Attached files">
                {attachments
                  .filter((file) => thumbKindOf(file.name))
                  .map((file) => (
                    <AttachmentThumb
                      key={file.id}
                      hash={project.hash}
                      name={file.name}
                      uploadId={file.uploadId}
                      status={file.status === "failed" ? "failed" : isPlaceable(file) ? "ready" : "uploading"}
                      error={file.error}
                      onOpen={isPlaceable(file) ? () => setPreviewing(file) : undefined}
                      onEdit={
                        isPlaceable(file) && previewKindOf(file) === "image"
                          ? () => setEditing({ source: file, replaceId: file.id })
                          : undefined
                      }
                      onRemove={() => removeAttachment(file.id)}
                    />
                  ))}
              </div>
            )}
            {(attachments.some((file) => !thumbKindOf(file.name)) || reference) && (
              // Inside the box and above the text: what you attached is part
              // of the message you are writing, not a separate tray.
              <div className="flex flex-wrap gap-1.5 px-3 pt-3">
                {reference && (
                  <span
                    title={`The message will refer the agent to ${reference.path}, line${
                      reference.from === reference.to
                        ? ` ${reference.from}`
                        : `s ${reference.from}-${reference.to}`
                    }`}
                    className="bg-ucch-active-bg text-foreground flex max-w-40 items-center gap-1.5 rounded-md py-1 pr-1 pl-2 font-mono text-xs @md:max-w-64"
                  >
                    <CodeIcon className="text-ucch-active size-3 shrink-0" />
                    <span className="truncate">
                      {basename(reference.path)}:{reference.from}
                      {reference.from !== reference.to && `-${reference.to}`}
                    </span>
                    <button
                      type="button"
                      onClick={() => setReference(null)}
                      className="hover:text-foreground text-muted-foreground shrink-0 rounded-sm p-0.5"
                    >
                      <XIcon className="size-3" />
                      <span className="sr-only">Remove code reference</span>
                    </button>
                  </span>
                )}
                {attachments.filter((file) => !thumbKindOf(file.name)).map((file) => (
                  <span
                    key={file.id}
                    title={
                      file.status === "failed"
                        ? `Upload failed: ${file.error ?? "unknown error"}`
                        : file.status === "uploading"
                          ? "Uploading…"
                          : // What the model will be told about this file: its
                            // text inline up to the model's budget, and the
                            // whole file copied into .attachments/ to read.
                            [
                              file.url ? `Fetched from ${file.url}` : null,
                              file.text !== null
                                ? `The agent reads its text${tokenLabel(file) ? ` (${tokenLabel(file)})` : ""}; long files are excerpted and read in full from the workspace copy`
                                : `The agent reads it from the workspace copy (${excludedReason(file)})`,
                              file.extract?.warning ?? null,
                              "It can also add the file to the project on request",
                            ]
                              .filter(Boolean)
                              .join(". ")
                    }
                    className={`flex max-w-40 items-center gap-1.5 rounded-md py-1 pr-1 pl-2 text-xs @md:max-w-64 ${
                      file.status === "failed"
                        ? "border-destructive/40 text-destructive border"
                        : "bg-muted text-muted-foreground"
                    }`}
                  >
                    {file.status === "uploading" ? (
                      <Loader2Icon className="size-3 shrink-0 animate-spin" />
                    ) : file.status === "failed" ? (
                      <AlertCircleIcon className="size-3 shrink-0" />
                    ) : (
                      <CheckIcon className="text-ucch-active size-3 shrink-0" />
                    )}
                    {/* Staged files are worth a second look before sending --
                        a screenshot pasted from the clipboard is the case that
                        needs it, since nothing has shown it yet. One still
                        uploading has nothing on the server to show. */}
                    {isPlaceable(file) ? (
                      <button
                        type="button"
                        onClick={() => setPreviewing(file)}
                        title={`Open ${file.name}`}
                        className="hover:text-foreground min-w-0 truncate text-left"
                      >
                        {describeAttachment(file)}
                      </button>
                    ) : (
                      <span className="truncate">{describeAttachment(file)}</span>
                    )}
                    {isPlaceable(file) && previewKindOf(file) === "image" && (
                      <button
                        type="button"
                        onClick={() => setEditing({ source: file, replaceId: file.id })}
                        title={`Draw on or crop ${file.name}`}
                        className="hover:text-foreground shrink-0 rounded-sm p-0.5"
                      >
                        <PencilIcon className="size-3" />
                        <span className="sr-only">Edit {file.name}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => removeAttachment(file.id)}
                      className="hover:text-foreground shrink-0 rounded-sm p-0.5"
                    >
                      <XIcon className="size-3" />
                      <span className="sr-only">Remove {file.name}</span>
                    </button>
                  </span>
                ))}
              </div>
            )}

            {/* One line to start, growing as it fills; send stays at the
                right end of the last line. */}
            <div className="flex items-end gap-2 px-4 pt-3.5 pb-1.5">
              <textarea
                ref={draftRef}
                value={draft}
                onChange={(e) => {
                  // Typing leaves the history walk: the text is yours again.
                  history.current = idleCursor;
                  // Typing takes the draft back from the mic.
                  if (voice.state !== "idle") voice.abort();
                  dictation.current = null;
                  setDraft(e.target.value);
                }}
                onPaste={(e) => {
                  // A pasted screenshot is the fastest way to show the agent
                  // what you mean, and it arrives here as a file on the
                  // clipboard -- the same thing the file picker hands over, so
                  // it takes the same path: staged on the server, chipped in the
                  // composer, and named in the message as a picture to look at.
                  // A pasted link on its own is read at once rather than after
                  // the typing pause (the link effect above). Links inside
                  // pasted text -- a log, an error, a page of notes -- stay
                  // text: the person pasted the words, not a reference.
                  const pastedText = e.clipboardData.getData("text/plain") ?? "";
                  // Every link in it, not only the first few the chips look at.
                  const pastedLinks = findLinks(pastedText, 1000);
                  const bareLink = pastedLinks.length === 1 && !/\s/.test(pastedText.trim());
                  if (bareLink) linkDelay.current = 0;
                  else for (const url of pastedLinks) dismissedLinks.current.add(url);
                  const files = clipboardFiles(e.clipboardData);
                  if (files.length === 0) return;
                  // Only a paste with nothing to type is swallowed, so pasting
                  // a table that travels with an image of itself still types.
                  if (!pasteCarriesText(e.clipboardData)) e.preventDefault();
                  void addFiles(files);
                }}
                onSelect={trackMenus}
                onBlur={() => setMenu(null)}
                role="combobox"
                aria-expanded={!!menu}
                aria-controls={menu ? menuListId : undefined}
                aria-activedescendant={
                  menu && menuItems.length ? `${menuListId}-${menuIndex}` : undefined
                }
                aria-autocomplete="list"
                onKeyDown={(e) => {
                  // While a menu is open it has the keys that would otherwise
                  // send, recall history, or stop the agent. With nothing in
                  // it, Enter falls through and sends: a `/path` is a message.
                  if (menu) {
                    const count = menuItems.length;
                    if (count && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                      e.preventDefault();
                      const step = e.key === "ArrowDown" ? 1 : -1;
                      setMenuIndex((i) => (i + step + count) % count);
                      return;
                    }
                    if (count && ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab")) {
                      e.preventDefault();
                      (menuItems[menuIndex] ?? menuItems[0]!).pick();
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      dismissedMenu.current = JSON.stringify(menu);
                      setMenu(null);
                      return;
                    }
                  }
                  // Enter sends; Shift+Enter is a newline. A chat composer that
                  // needs the mouse to send is a chat composer nobody uses.
                  // While the agent works, Enter steers it and Ctrl/Cmd+Enter
                  // stops it to send this instead.
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    if (running && (e.ctrlKey || e.metaKey) && !asideQuestion(draft)) stopAndSend();
                    else submit();
                  }
                  // What the progress line above says it does.
                  if (e.key === "Escape" && waitingForUploads) {
                    e.preventDefault();
                    setWaitingForUploads(false);
                  }
                  if (e.key === "Escape" && running) {
                    e.preventDefault();
                    void cancel();
                  }
                  // Up recalls the previous prompt and Down comes forward, while
                  // the caret is at the end of the draft; Alt+arrows anywhere.
                  const el = e.currentTarget;
                  const direction = historyDirection({
                    key: e.key,
                    altKey: e.altKey,
                    ctrlKey: e.ctrlKey,
                    metaKey: e.metaKey,
                    shiftKey: e.shiftKey,
                    caretAtEnd: el.selectionStart === el.selectionEnd && el.selectionEnd === el.value.length,
                  });
                  if (direction) {
                    e.preventDefault();
                    recall(direction);
                  }
                }}
                rows={MIN_COMPOSER_LINES}
                // Open while the agent works: Enter steers the turn in flight.
                disabled={!threadId || sending}
                placeholder={
                  threadId
                    ? running
                      ? queuedAhead !== null
                        ? `${queuedLabel(queuedAhead, queueReason)} Type to steer it, /btw to ask aside…`
                        : research
                          ? "Researching… Type to steer it, /btw to ask aside"
                          : documentation
                            ? "Documenting… Type to steer it, /btw to ask aside"
                            : "The agent is working… Type to steer it, /btw to ask aside"
                      : untilDone
                        ? "What should be done? The agent keeps going until it is"
                        : research
                        ? "What should the agent find out?"
                        : documentation
                          ? "What document should the agent write, edit or read?"
                          : session?.parentThreadId
                            ? "Ask this subagent…"
                            : "Ask anything, @ files, $ skills, / commands"
                    : "Opening the thread…"
                }
                className={cn(
                  // 16px on a phone: iOS zooms the page into any field set smaller,
                  // and does not zoom back out.
                  "placeholder:text-muted-foreground min-w-0 flex-1 resize-none border-0 bg-transparent px-0 py-1.5 text-base sm:text-sm focus:outline-none disabled:opacity-60",
                  // Room to start writing before it has to grow.
                  empty && "@2xl:min-h-16",
                )}
                />
            </div>
            {/* Under what you type, inside the same box: add on the left,
                then the model -- the setting that matters most -- with its
                effort and the agent's access; the harness, the context and
                Send on the right. One line at any width: on a phone the names
                truncate rather than wrap. */}
            <div className="flex min-w-0 items-center gap-x-0.5 px-2 pb-2">
              <AttachMenu
                disabled={!threadId || sending || running}
                onAddFiles={() => fileRef.current?.click()}
                untilDone={untilDone}
                untilDoneBlocker={runBlocker}
                onUntilDone={setUntilDone}
                {...(knowledgeWorkspace ? { knowledge: knowledgeChoice, onKnowledge: setKnowledgeChoice } : {})}
              />
              <MicButton
                state={voice.state}
                unavailable={voice.unavailable}
                disabled={!threadId || sending || running}
                onClick={toggleDictation}
              />
              {/* The bases, once the + menu's Knowledge is off Web only. */}
              {knowledgeWorkspace && knowledgeChoice.mode !== "web" && (
                <KnowledgeBaseSelect
                  workspaceId={knowledgeWorkspace}
                  value={knowledgeChoice}
                  onChange={setKnowledgeChoice}
                  disabled={!threadId || sending}
                />
              )}
              {/* The mode, shown where it was switched on. A toggle buried
                  in a menu needs something visible saying it is still on,
                  and this is also the fastest way to turn it off. */}
              {designOn && (
                <button
                  type="button"
                  onClick={toggleDesign}
                  disabled={!threadId}
                  title={`Designer mode: every message designs on the Design board${mode || planning ? " (this one is " + (planning ? "a plan" : MODE_LABEL[mode!].toLowerCase()) + " instead)" : ""}. Click to turn off.`}
                  data-testid="design-mode"
                  className="bg-ucch-active-bg text-foreground hover:text-muted-foreground flex h-7 items-center gap-1 rounded-full py-1 pr-1.5 pl-2 text-xs transition-colors disabled:opacity-60"
                >
                  <PaletteIcon className="size-3.5" />
                  Design
                  <XIcon className="size-3 opacity-70" />
                  <span className="sr-only">Turn Designer mode off</span>
                </button>
              )}
              {planning && (
                <button
                  type="button"
                  onClick={() => setPlanning(false)}
                  disabled={sending || running}
                  title="Plan mode: the agent plans and asks, changing nothing, until you run the plan. Click to turn off."
                  data-testid="plan-mode"
                  className="bg-ucch-active-bg text-foreground hover:text-muted-foreground flex h-7 items-center gap-1 rounded-full py-1 pr-1.5 pl-2 text-xs transition-colors disabled:opacity-60"
                >
                  <ListChecksIcon className="size-3.5" />
                  Plan
                  <XIcon className="size-3 opacity-70" />
                  <span className="sr-only">Turn plan mode off</span>
                </button>
              )}
              {untilDone && (
                <button
                  type="button"
                  onClick={() => setUntilDone(false)}
                  disabled={sending}
                  title="Keep going until done: this message starts a run with it as the goal. Click to turn off."
                  data-testid="until-done"
                  className="bg-ucch-active-bg text-foreground hover:text-muted-foreground flex h-7 items-center gap-1 rounded-full py-1 pr-1.5 pl-2 text-xs transition-colors disabled:opacity-60"
                >
                  <RepeatIcon className="size-3.5" />
                  Until done
                  <XIcon className="size-3 opacity-70" />
                  <span className="sr-only">Turn keep going until done off</span>
                </button>
              )}
              {mode && (
                <button
                  type="button"
                  onClick={() => setMode(null)}
                  disabled={sending || running}
                  title={
                    research
                      ? cli
                        ? `Research mode: researched on OpenRouter first, then handed to ${provider}. Click to turn off.`
                        : "Research mode: search, read, then browse. Click to turn off."
                      : cli
                        ? `Documentation mode: ${provider} is handed the document rules and scripts. Click to turn off.`
                        : "Documentation mode: plan, write, render, then check the layout. Click to turn off."
                  }
                  className="bg-ucch-active-bg text-foreground hover:text-muted-foreground flex h-7 items-center gap-1 rounded-full py-1 pr-1.5 pl-2 text-xs transition-colors disabled:opacity-60"
                >
                  {(() => {
                    const ModeIcon = MODE_ICON[mode];
                    return <ModeIcon className="size-3.5" />;
                  })()}
                  {MODE_LABEL[mode]}
                  <XIcon className="size-3 opacity-70" />
                  <span className="sr-only">Turn {MODE_LABEL[mode].toLowerCase()} off</span>
                </button>
              )}
              {/* Hidden, and clicked by the menu item: the native control is
                  the only way to open the file manager, and its own chrome
                  has no place in a composer. */}
              <input
                ref={fileRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  void addFiles(e.target.files);
                  e.target.value = "";
                }}
              />

              <ComposerDivider />
              <ModelSelect
                models={catalogue}
                value={activeModel}
                onChange={chooseModel}
                look="inline"
                disabled={sending || running}
              />
              {/* Only where it means something: a model that takes effort,
                  under a harness that passes it on. */}
              {effortLevels && <ComposerDivider />}
              {effortLevels && (
                <EffortSelect
                  value={sentEffort}
                  levels={effortLevels}
                  offMeansDefault={offMeans}
                  onChange={setEffort}
                  look="inline"
                  disabled={sending}
                />
              )}
              {/* What the agent may do before it asks: the account's setting,
                  changeable here where it matters, beside the model's effort. */}
              <AccessSelect disabled={sending} />
              {/* How full the context window is, and the handover when it nears the limit.
                  Only where the session card is not beside the chat: there
                  it reads out as a bar under the git rows instead. */}
              <span className="contents @[84rem]/session:hidden">
                <ComposerDivider />
                <ContextMeter
                  tokens={contextReading.tokens}
                  limit={contextReading.limit}
                  threshold={contextReading.threshold}
                  forceRatio={contextReading.forceRatio}
                  live={contextReading.live}
                  unknown={contextReading.unknown}
                  cacheExpiresAt={contextReading.cacheExpiresAt}
                  onHandover={handover}
                  handingOver={contextReading.handingOver}
                  disabledReason={contextReading.disabledReason}
                  disabled={contextReading.disabled}
                />
              </span>
              <div className="ml-auto flex shrink-0 items-center gap-0.5 @lg:min-w-0 @lg:shrink">
                {/* The pilot's quota, always in view for its one user (plan11). */}
                {hasAntigravity(providers.cards) && <AntigravityQuotaIndicator running={running} />}
                <ProviderSelect
                  providers={providers}
                  value={provider}
                  locked={boundProvider}
                  onChange={chooseProvider}
                  onSwitch={(id) => void switchHarness(id)}
                  accounts={accounts}
                  currentProfileId={currentProfileId}
                  onAccount={(account) => void chooseAccount(account)}
                  modelKeys={modelKeys}
                  currentKeyId={modelKeyId}
                  onModelKey={chooseModelKey}
                  look="inline"
                  disabled={sending || running}
                />
                {running && draft.trim() && (
                  // Beside Stop while there is something to say: the message
                  // goes to the agent at its next step, and the turn goes on.
                  <Button
                    type="submit"
                    size="icon"
                    className="size-8 shrink-0 rounded-full"
                    disabled={sending || !threadId}
                    title={asideQuestion(draft) ? "Ask on the side (Enter)" : "Steer the agent (Enter) · Stop and send instead (Ctrl+Enter)"}
                    data-testid="composer-steer"
                  >
                    {sending ? <Loader2Icon className="animate-spin" /> : asideQuestion(draft) ? <MessageCircleQuestionIcon /> : <ArrowUpIcon />}
                    <span className="sr-only">{asideQuestion(draft) ? "Ask on the side" : "Steer the agent"}</span>
                  </Button>
                )}
                {running ? (
                  // The same button position, so the reader does not have to
                  // look for it: while a turn runs, Send is Stop; a message
                  // typed meanwhile steers it, from the button beside.
                  <Button
                    type="button"
                    size="icon"
                    variant="secondary"
                    className="size-8 shrink-0 rounded-full"
                    onClick={() => void cancel()}
                    disabled={cancelling}
                    title="Stop the agent"
                  >
                    {cancelling ? <Loader2Icon className="animate-spin" /> : <SquareIcon />}
                    <span className="sr-only">Stop</span>
                  </Button>
                ) : (
                  <Button
                    type="submit"
                    size="icon"
                    // On the opening screen it appears once there is something
                    // to send, rather than sitting greyed out in an empty box.
                    className={cn(
                      "size-8 shrink-0 rounded-full",
                      empty && !draft.trim() && attachments.length === 0 && "@2xl:hidden",
                    )}
                    // Files on their own are a message too, so an empty
                    // draft with something attached still sends. One still
                    // uploading queues the send rather than blocking it;
                    // while queued, the button cancels the wait.
                    disabled={
                      !waitingForUploads &&
                      ((!draft.trim() && attachments.length === 0) ||
                        // A reference needs an instruction to go with it.
                        (reference !== null && !draft.trim()) ||
                        !threadId ||
                        sending ||
                        // The mention's error under the box says why.
                        directiveError !== null ||
                        // The worktree notice says why.
                        worktreeBlocked)
                    }
                    onClick={(e) => {
                      if (!waitingForUploads) return;
                      e.preventDefault();
                      setWaitingForUploads(false);
                    }}
                    title={waitingForUploads ? "Waiting for uploads… (click to cancel)" : undefined}
                    data-testid="composer-send"
                    data-waiting={waitingForUploads || undefined}
                  >
                    {sending || waitingForUploads ? <Loader2Icon className="animate-spin" /> : <ArrowUpIcon />}
                    <span className="sr-only">{waitingForUploads ? "Waiting for uploads, click to cancel" : "Send"}</span>
                  </Button>
                )}
              </div>
            </div>
          </form>
          )}
          {/* What the server would refuse the send for, from the same parser. */}
          {directiveError && (
            <p role="alert" className="text-danger px-1 pt-1 text-xs" data-testid="directive-error">
              {directiveError}
            </p>
          )}

          {/* A first thread: three ways in, each filling the draft -- never
              sending -- so the reader can still edit it before it goes. */}
          {empty && !draft.trim() && (
            <div className="flex flex-wrap justify-center gap-1.5 pt-1" data-testid="composer-suggestions">
              {SUGGESTIONS.map(({ icon: Icon, label, prompt }) => (
                <button
                  key={label}
                  type="button"
                  disabled={!threadId || sending}
                  onClick={() => {
                    setDraft(prompt);
                    requestAnimationFrame(() => draftRef.current?.focus({ preventScroll: true }));
                  }}
                  className="text-muted-foreground hover:text-foreground hover:bg-muted bg-background flex h-7 items-center gap-1.5 rounded-full border px-3 text-xs transition-colors disabled:opacity-50"
                >
                  <Icon className="size-3.5" />
                  {label}
                </button>
              ))}
            </div>
          )}

          {worktree && worktree.state !== "ready" && (
            <span
              className={cn(
                "truncate px-1.5 text-xs",
                worktree.state === "error" ? "text-destructive" : "text-muted-foreground",
              )}
            >
              {worktree.state === "error"
                ? `The worktree for ${worktree.branch} could not be made: ${worktree.failure ?? "unknown error"}. Start a new session to try again.`
                : `Preparing a worktree on ${worktree.branch}…`}
            </span>
          )}
          {error && <span className="text-destructive truncate px-1.5 text-xs">{error}</span>}
          {!error && othersHere.length > 0 && (
            <span
              className={cn(
                "flex items-center gap-1 truncate px-1.5 text-xs",
                remoteTyping ? "text-warning" : "text-muted-foreground",
              )}
              title="This conversation and its prompt are shared live with your other windows."
            >
              <span
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  remoteTyping ? "animate-pulse bg-warning" : "bg-success",
                )}
              />
              {remoteTyping ? "Typing in another window…" : "Open in another window"}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * "Good morning, <first name>" over an empty conversation.
 *
 * The time of day is the browser's, so it is worked out after mount: the
 * server's clock and timezone are not the reader's, and rendering one there
 * would greet them with the wrong part of the day and a hydration mismatch.
 */
/** The empty thread's starting points: each fills the draft, none sends. */
const SUGGESTIONS = [
  {
    icon: CompassIcon,
    label: "Explain this project",
    prompt: "Give me a tour of this project: what it does, how it is laid out, and where to change things.",
  },
  {
    icon: BugIcon,
    label: "Find bugs",
    prompt: "Review the code for likely bugs and list the most important ones with file and line.",
  },
  {
    icon: ListChecksIcon,
    label: "Plan a feature",
    prompt: "Help me plan a new feature. Ask me what it should do, then propose the steps.",
  },
] as const;

/** The hairline between the composer's pickers, as in a toolbar. */
function ComposerDivider() {
  return <span aria-hidden className="bg-border mx-1 hidden h-4 w-px shrink-0 @md:block" />;
}

function Greeting() {
  const name = useViewerFirstName();
  const [part, setPart] = useState<string | null>(null);
  useEffect(() => {
    const hour = new Date().getHours();
    setPart(hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening");
  }, []);

  return (
    <div className="flex items-center justify-center gap-3">
      <AsteriskIcon aria-hidden className="text-ucch-active size-10 shrink-0" strokeWidth={1.5} />
      <h1 className="font-serif text-3xl tracking-tight @4xl:text-4xl">
        {part ? `Good ${part}` : "Hello"}
        {name && `, ${name}`}
      </h1>
    </div>
  );
}

/**
 * The plus under the composer.
 *
 * Files work today; the rest are named because the menu is the place a user goes looking for them, and a
 * menu that grows an item later teaches nothing about where the first one
 * lives. They are disabled rather than hidden -- "not yet" is information,
 * and an empty menu is not.
 *
 * Research and Documentation are not here: they are modes, switched with
 * `/research` and `/documentation`.
 */
function AttachMenu({
  disabled,
  onAddFiles,
  untilDone,
  untilDoneBlocker,
  onUntilDone,
  knowledge,
  onKnowledge,
}: {
  disabled: boolean;
  onAddFiles: () => void;
  /** "Keep going until done": the next message starts a run (plan15 L1). */
  untilDone: boolean;
  /** Why a run cannot start here, or null. */
  untilDoneBlocker: string | null;
  onUntilDone: (on: boolean) => void;
  /** Where the agent may look, and the bases: absent where the workspace is not known. */
  knowledge?: KnowledgeChoice;
  onKnowledge?: (next: KnowledgeChoice) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="text-muted-foreground hover:text-foreground size-8 rounded-full"
            disabled={disabled}
            title="Add to this message"
          />
        }
      >
        <PlusIcon />
        <span className="sr-only">Add to this message</span>
      </DropdownMenuTrigger>
      {/* Opens upward: the composer sits on the floor of the panel, and a
          menu dropping from it would open off-screen. */}
      <DropdownMenuContent side="top" align="start" className="w-56">
        <DropdownMenuItem onClick={onAddFiles}>
          <PaperclipIcon />
          Upload or add files
        </DropdownMenuItem>
        <DropdownMenuCheckboxItem
          checked={untilDone}
          disabled={!untilDone && untilDoneBlocker !== null}
          onCheckedChange={(checked) => onUntilDone(checked)}
          title={untilDoneBlocker ?? "The message becomes a run's goal: a feature list, then session after session until every feature passes"}
        >
          <RepeatIcon />
          Keep going until done
        </DropdownMenuCheckboxItem>
        <DropdownMenuItem disabled>
          <SparklesIcon />
          Skills
        </DropdownMenuItem>
        <DropdownMenuItem disabled>
          <BlocksIcon />
          Connectors
        </DropdownMenuItem>
        {knowledge && onKnowledge && (
          <>
            <DropdownMenuSeparator />
            <KnowledgeModeSubmenu value={knowledge} onChange={onKnowledge} />
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The mic beside the plus. One click starts dictation into the draft at
 * the caret, and a second stops it. Where the browser cannot recognise
 * speech itself, the clip is sent to the server after stop, and a spinner
 * shows until the text comes back.
 */
function MicButton({
  state,
  unavailable,
  disabled,
  onClick,
}: {
  state: VoiceState;
  /** Why dictation cannot work here. The button stays, and a click says why. */
  unavailable: string | null;
  disabled: boolean;
  onClick: () => void;
}) {
  const listening = state === "listening";
  const label = listening
    ? "Stop dictating"
    : state === "transcribing"
      ? "Transcribing…"
      : unavailable
        ? `Dictation unavailable: ${unavailable}`
        : "Dictate";
  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      className={cn(
        "text-muted-foreground hover:text-foreground relative size-8 rounded-full",
        listening && "bg-ucch-active-bg text-ucch-active hover:text-ucch-active",
      )}
      disabled={(disabled && !listening) || state === "transcribing"}
      onClick={onClick}
      aria-pressed={listening}
      title={label}
    >
      {state === "transcribing" ? (
        <Loader2Icon className="animate-spin" />
      ) : (
        unavailable ? <MicOffIcon /> : <MicIcon className={cn(listening && "animate-pulse")} />
      )}
      <span className="sr-only">{label}</span>
    </Button>
  );
}

/**
 * Creates a thread and returns its id, or null if the command was refused.
 * Carries your subscription choice for the workspace; the server ignores it
 * unless the workspace lets members choose.
 */
const NO_ROWS: readonly ClientEvent[] = [];
const NO_TURNS: readonly LiveTurn[] = [];
const subscribeToNothing = () => () => {};

async function createThread(client: UcchClient, project: Project): Promise<string | null> {
  const created = await client.dispatch({
    type: "thread.create",
    projectId: project.id,
  });
  const event = created[0]?.event;
  return event?.type === "thread.created" ? event.threadId : null;
}


/**
 * One message. Memoised: while an answer streams only its own message is a
 * new object (`overlayLive`), so every other one is skipped.
 */
/** The rail's id for the prompt at `position`, and its anchor in the DOM (`data-turn-id`). */
function turnAnchor(position: number): string {
  return `m${position}`;
}

/**
 * What a Reviewer or Council card needs beyond its message: the thread it
 * dispatches to, and the models "Review with…" offers (every signed-in
 * harness's list, not just the composer's). A context, so the memoised
 * rows do not re-render when it is the same.
 */
const DeliberationHost = createContext<{ threadId: string | null; models: readonly ReviewModelChoice[] }>({ threadId: null, models: [] });

const Message = memo(function Message({
  ref,
  anchor,
  message,
  hash,
  onPreview,
  rating,
  onRate,
  neighbours,
  onJump,
  viewMode,
  outstanding = null,
}: {
  ref: Ref<HTMLDivElement>;
  /** On a prompt: the rail's anchor for its turn. */
  anchor?: string;
  message: ChatMessage;
  hash: string;
  onPreview: (file: PreviewableAttachment) => void;
  rating: Rating | null;
  onRate: (turnId: string, rating: Rating | null) => void;
  /** The prompts before and after this one; only set on a user message. */
  neighbours: PromptNeighbours | undefined;
  onJump: (index: number) => void;
  /** "transcript": every step inline, CLI-style (Settings → Preferences). */
  viewMode: ChatViewMode;
  /** On the newest answer: what the session still has out, so it does not read as done. */
  outstanding?: string | null;
}) {
  if (message.deliberation) return <div ref={ref}><DeliberationRow state={message.deliberation} /></div>;
  if (message.fromReviewer) return <div ref={ref}><ReviewerMessage message={message} /></div>;
  if (message.switched) return <HarnessSwitchRow ref={ref} change={message.switched} />;
  if (message.cleared) return <ContextClearedRow ref={ref} />;
  if (message.runNote) return <RunNoteRow ref={ref} note={message.runNote} />;
  if (message.agentMessage) return <div ref={ref}><AgentSessionMessage message={message} /></div>;
  if (message.role === "user") {
    const sent = describeSent(message.startedAt);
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
              <PullRefText text={message.text} />
            </p>
          ))}

        {/* One tag per file, under the message it came with. What the model
            was told -- ids, staging, any inlined contents -- stays in the
            log and out of the reader's way.
            
            A tag with an upload behind it is two controls: the name opens the
            file, and the arrow saves it. A failed upload is neither -- there
            are no bytes to offer -- so it stays a label. */}
        {message.attachments?.some((file) => file.uploadId && thumbKindOf(file.name)) && (
          <div className="flex max-w-[92%] flex-wrap justify-end gap-1.5 @md:max-w-[85%]">
            {message.attachments
              .filter((file) => file.uploadId && thumbKindOf(file.name))
              .map((file, i) => (
                <AttachmentThumb
                  key={`${file.name}-${i}`}
                  hash={hash}
                  name={file.name}
                  uploadId={file.uploadId}
                  size="sm"
                  onOpen={() => onPreview(file)}
                />
              ))}
          </div>
        )}
        {message.attachments?.some((file) => !(file.uploadId && thumbKindOf(file.name))) && (
          <div className="flex max-w-[92%] flex-wrap justify-end gap-1.5 @md:max-w-[85%]">
            {message.attachments.filter((file) => !(file.uploadId && thumbKindOf(file.name))).map((file, i) => (
              <span
                key={`${file.name}-${i}`}
                title={`${file.type || "file"} · ${formatBytes(file.size)}${
                  file.uploadId ? "" : " · upload failed"
                }`}
                className={`flex max-w-48 items-center rounded-md text-xs @md:max-w-64 ${
                  file.uploadId
                    ? "bg-muted text-muted-foreground"
                    : "border-destructive/40 text-destructive border px-2 py-1 gap-1.5"
                }`}
              >
                {file.uploadId ? (
                  <>
                    <button
                      type="button"
                      onClick={() => onPreview(file)}
                      title={`Open ${file.name}`}
                      className="hover:text-foreground flex min-w-0 items-center gap-1.5 rounded-l-md py-1 pr-1 pl-2"
                    >
                      <PaperclipIcon className="size-3 shrink-0" />
                      <span className="truncate">{file.name}</span>
                      <span className="text-muted-foreground shrink-0">{formatBytes(file.size)}</span>
                    </button>
                    <a
                      href={uploadContentUrl(hash, file.uploadId, { download: true })}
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
      {!transcript && work.length > 0 && <WorkDropdown items={work} working={working} message={message} />}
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

      {/* Under every finished answer: how long it took, and what the reader
          made of it. Not while the turn is still running -- a rating on an
          unfinished answer would be a rating of the wrong thing. */}
      {!message.streaming && message.turnId && (
        <MessageFooter
          turnId={message.turnId}
          timing={describeTiming(message, undefined, outstanding)}
          billing={message.provider ? billingLabel(message.provider) : null}
          rating={rating}
          onRate={onRate}
          answer={answers.map((answer) => answer.text.trim()).filter(Boolean).join("\n\n")}
        />
      )}
    </div>
  );
});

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
 * One end of a handoff (solution §5.4): a rule with a link to the other
 * thread -- "Continued in →" at the foot of the old one, "Continued from ←"
 * at the head of the new. Plain text when there is no address to go to.
 */
function HandoffRow({ direction, href, label }: { direction: "in" | "from"; href: string | null; label: string }) {
  const Icon = direction === "in" ? ArrowRightIcon : ArrowLeftIcon;
  const body = (
    <>
      {direction === "from" && <Icon className="size-3.5 shrink-0" />}
      <span>{label}</span>
      {direction === "in" && <Icon className="size-3.5 shrink-0" />}
    </>
  );
  return (
    <div className="text-muted-foreground flex items-center gap-3 text-xs" data-testid={`continued-${direction}`}>
      <span className="bg-border h-px flex-1" />
      {href ? (
        <TransitionLink href={href} className="hover:text-foreground flex items-center gap-1.5 underline-offset-2 hover:underline">
          {body}
        </TransitionLink>
      ) : (
        <span className="flex items-center gap-1.5">{body}</span>
      )}
      <span className="bg-border h-px flex-1" />
    </div>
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
function renderSubagentWork(message: ChatMessage) {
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
function CompactionDivider({ part }: { part: CompactionPart }) {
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

/**
 * A `/btw` question and its answer, above the box: a side note, not part of
 * the conversation, gone once dismissed (or the page is left).
 */
function AsideCard({
  aside,
  onDismiss,
}: {
  aside: { question: string; answer?: string; error?: string };
  onDismiss: () => void;
}) {
  const pending = aside.answer === undefined && aside.error === undefined;
  return (
    <div className="bg-muted relative rounded-xl border px-3 py-2 text-sm" data-testid="aside-card" data-pending={pending || undefined}>
      <div className="text-muted-foreground flex items-start gap-1.5 pr-6 text-xs">
        <MessageCircleQuestionIcon className="mt-px size-3.5 shrink-0" />
        <span className="min-w-0 break-words">
          <span className="font-medium">btw</span> {aside.question}
        </span>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        className="text-muted-foreground hover:text-foreground absolute top-1.5 right-1.5 rounded p-0.5"
        title="Dismiss"
        data-testid="aside-dismiss"
      >
        <XIcon className="size-3.5" />
        <span className="sr-only">Dismiss</span>
      </button>
      <div className="mt-1 max-h-72 overflow-y-auto">
        {pending ? (
          <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
            <Loader2Icon className="size-3 animate-spin" />
            Answering on the side…
          </p>
        ) : aside.error !== undefined ? (
          <p role="alert" className="text-danger text-xs">
            {aside.error}
          </p>
        ) : (
          <Markdown>{aside.answer!}</Markdown>
        )}
      </div>
    </div>
  );
}

/**
 * `/list`: the project's planned tasks, above the box. Picking one puts its
 * plan and files in the box to edit before sending; the arrow beside it
 * opens it on the workspace's task board. Gone once dismissed (or the page
 * is left).
 */
function PlannedTasksCard({
  list,
  workspaceHash,
  onDismiss,
  onPick,
  picking,
}: {
  list: { tasks?: Task[]; error?: string };
  workspaceHash: string;
  onDismiss: () => void;
  onPick: (task: Task) => void;
  /** The task being put in the box, while its files are looked up. */
  picking: string | null;
}) {
  const pending = list.tasks === undefined && list.error === undefined;
  return (
    <div className="composer-glass relative rounded-xl border px-3 py-2 text-sm" data-testid="planned-card" data-pending={pending || undefined}>
      <div className="text-muted-foreground flex items-center gap-1.5 pr-6 text-xs">
        <ListTodoIcon className="size-3.5 shrink-0" />
        <span className="font-medium">Planned</span>
        {list.tasks && <span>· {list.tasks.length === 1 ? "1 task" : `${list.tasks.length} tasks`} waiting to start</span>}
      </div>
      <button
        type="button"
        onClick={onDismiss}
        className="text-muted-foreground hover:text-foreground absolute top-1.5 right-1.5 rounded p-0.5"
        title="Dismiss"
        data-testid="planned-dismiss"
      >
        <XIcon className="size-3.5" />
        <span className="sr-only">Dismiss</span>
      </button>
      <div className="mt-1 max-h-72 overflow-y-auto">
        {pending ? (
          <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
            <Loader2Icon className="size-3 animate-spin" />
            Loading the planned tasks…
          </p>
        ) : list.error !== undefined ? (
          <p role="alert" className="text-danger text-xs">
            {list.error}
          </p>
        ) : list.tasks!.length === 0 ? (
          <p className="text-muted-foreground text-xs">Nothing planned for this project.</p>
        ) : (
          <ol className="flex flex-col gap-0.5">
            {list.tasks!.map((task, i) => (
              <li key={task.id} className="group/planned flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => onPick(task)}
                  disabled={picking !== null}
                  title="Put this task in the message box, to edit before sending"
                  className="hover:bg-background/60 focus-visible:ring-ring flex min-w-0 flex-1 items-baseline gap-2 rounded-md px-1.5 py-1 text-left outline-none focus-visible:ring-2 disabled:cursor-progress"
                  data-testid="planned-task"
                >
                  <span className="text-muted-foreground w-4 shrink-0 text-right text-xs tabular-nums">
                    {picking === task.id ? <Loader2Icon className="inline size-3 animate-spin" /> : i + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{task.title}</span>
                    {task.description.trim() && task.description.trim() !== "." && (
                      <span className="text-muted-foreground line-clamp-1 text-xs">{task.description.trim()}</span>
                    )}
                  </span>
                  {(() => {
                    // The files picking it attaches, so it is plain they come along.
                    const files = task.references.filter((ref) => ref.kind === "upload");
                    return (
                      files.length > 0 && (
                        <span
                          className="text-muted-foreground flex shrink-0 items-center gap-0.5 text-xs tabular-nums"
                          title={files.map((ref) => ref.name).join("\n")}
                          data-testid="planned-task-files"
                        >
                          <PaperclipIcon className="size-3" />
                          {files.length}
                          <span className="sr-only">{files.length === 1 ? " file" : " files"}</span>
                        </span>
                      )
                    );
                  })()}
                  {task.priority !== 0 && (
                    <span className="text-muted-foreground shrink-0 text-xs">{TASK_PRIORITY_LABELS[task.priority]}</span>
                  )}
                  {task.status !== "idle" && <span className="text-muted-foreground shrink-0 text-xs">{task.status.replace("_", " ")}</span>}
                </button>
                <TransitionLink
                  href={`/task/${workspaceHash}?task=${encodeURIComponent(task.id)}`}
                  className="text-muted-foreground hover:text-foreground hover:bg-background/60 focus-visible:ring-ring grid size-6 shrink-0 place-items-center rounded-md outline-none focus-visible:ring-2"
                  title="Open on the task board"
                  data-testid="planned-task-open"
                >
                  <SquareArrowOutUpRightIcon className="size-3" />
                  <span className="sr-only">Open {task.title} on the task board</span>
                </TransitionLink>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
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
 */
function WorkDropdown({
  items,
  working,
  message,
}: {
  items: WorkItem[];
  working: boolean;
  message: ChatMessage;
}) {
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
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 select-none [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon className="size-3.5 shrink-0 transition-transform group-open/work:rotate-90" />
        {working ? (
          <Loader2Icon className="size-3.5 shrink-0 animate-spin" />
        ) : (
          <BrainIcon className="size-3.5 shrink-0" />
        )}
        <span className="text-foreground font-medium">{working ? "Working" : "Thought"}</span>
        <span className="truncate">{what}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          {failed && <span className="text-destructive">a call failed</span>}
          {elapsed && <span className="tabular-nums">{elapsed}</span>}
        </span>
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
  rating,
  onRate,
  answer,
}: {
  turnId: string;
  timing: string | null;
  /** What the turn was billed to -- the one thing the chat says about a provider. */
  billing: string | null;
  rating: Rating | null;
  onRate: (turnId: string, rating: Rating | null) => void;
  /** The answer's prose, as the model wrote it. */
  answer: string;
}) {

  const thumb = (value: Rating, Icon: typeof ThumbsUpIcon, label: string) => (
    <button
      type="button"
      aria-label={label}
      aria-pressed={rating === value}
      title={label}
      onClick={() => onRate(turnId, rating === value ? null : value)}
      className={`hover:text-foreground flex size-7 items-center justify-center rounded-md transition-colors ${
        rating === value ? "text-foreground bg-muted" : ""
      }`}
    >
      <Icon className="size-3.5" />
    </button>
  );

  return (
    <div className="text-muted-foreground flex flex-wrap items-center gap-1 text-xs">
      {thumb("up", ThumbsUpIcon, "Good answer")}
      {thumb("down", ThumbsDownIcon, "Bad answer")}
      {answer && <CopyButton text={answer} label="Copy answer" />}
      {timing && <span className="ml-1 tabular-nums">{timing}</span>}
      {billing && (
        <span className="ml-1" title="Which account this turn was billed to">
          · {billing}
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

function isProviderId(value: unknown): value is ProviderId {
  return value === "native" || value === "claude" || value === "codex";
}

/** How each mode is named and drawn wherever it is shown. */
const MODE_LABEL: Record<MessageMode, string> = {
  research: "Research",
  documentation: "Documentation",
  design: "Design",
};
const MODE_ICON: Record<MessageMode, typeof TelescopeIcon> = {
  research: TelescopeIcon,
  documentation: FileTextIcon,
  design: PaletteIcon,
};

/**
 * The mode a shared draft carries: null for none, undefined when the draft
 * says nothing. A draft from before `mode` existed may still carry the old
 * `research` flag.
 */
export function draftMode(draft: ComposerDraft): MessageMode | null | undefined {
  if (draft.mode !== undefined) return draft.mode;
  if (draft.research !== undefined) return draft.research ? "research" : null;
  return undefined;
}

/** What the prompt box holds, as it is shared: only files that have reached the server travel. */
function composerDraft(
  text: string,
  attachments: readonly Attachment[],
  reference: CodeReference | null,
  mode: MessageMode | null,
  effort: ReasoningEffort,
): ComposerDraft {
  return {
    text,
    attachments: attachments
      .filter((a) => a.status === "staged" && a.uploadId)
      .map((a) => ({
        id: a.id,
        name: a.name,
        size: a.size,
        type: a.type,
        text: a.text,
        uploadId: a.uploadId,
        status: a.status,
      })),
    reference,
    // Both, so a window still running the old build keeps its toggle right.
    research: mode === "research",
    ...(mode ? { mode } : {}),
    effort,
  };
}

/**
 * The composer's line while the sent message waits for a slot: what holds it
 * back, in words, and how many start first when any do.
 */
function queuedLabel(ahead: number, reason: QueueReason | null): string {
  const first = ahead > 0 ? ` ${ahead} ${ahead === 1 ? "turn is" : "turns are"} ahead of it.` : "";
  switch (reason) {
    case "account":
      return `Waiting — your account is already running its limit of agents; this starts when one finishes.${first}`;
    case "server":
      return `Waiting — the server is running as many agents as it allows; this starts when one finishes.${first}`;
    case "memory":
      return `Waiting — server memory (RAM) is at its limit; this starts once memory frees up.${first}`;
    case "cpu":
      return `Waiting — server CPU is at its limit; this starts once the load drops.${first}`;
    default:
      return `Queued — ${ahead} ahead.`;
  }
}
