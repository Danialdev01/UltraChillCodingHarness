"use client"

import * as React from "react"
import {
  ArrowUpIcon,
  ClockIcon,
  Loader2Icon,
  PaperclipIcon,
  PlusIcon,
  QuoteIcon,
  ServerIcon,
  SparklesIcon,
  SquareIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react"
import type { DomainEvent, ReasoningEffort, RemoteChatQueued, SshHostSummary } from "@ucch/protocol"
import { CLAUDE_DEFAULT_EFFORT, cliContextWindow } from "@ucch/protocol/plain"

import { Message } from "@/components/chat-message"
import { AttachMenu } from "@/components/composer/attach-menu"
import { AttachmentChips } from "@/components/composer/attachment-chips"
import { ComposerDivider, ComposerShell, ComposerTextarea } from "@/components/composer/composer-shell"
import { MicButton } from "@/components/composer/mic-button"
import { useComposerAttachments } from "@/components/composer/use-composer-attachments"
import { ContextMeter } from "@/components/context-meter"
import {
  EffortSelect,
  ModelSelect,
  NATIVE_EFFORTS,
  sourcesOf,
  useModels,
  type ModelChoice,
} from "@/components/model-picker"
import { PermissionPromptCard } from "@/components/permission-prompt"
import { ProviderSelect, useProviders } from "@/components/provider-picker"
import { RemoteChatHistory } from "@/components/terminal/remote-chat-history"
import {
  contextShown,
  MAX_FILE_BYTES,
  MAX_FILES,
  parseChoice,
  pickModel,
  splitTerminalQuote,
  suggestedCommands,
  type AgentChoice,
} from "@/components/terminal/remote-chat-state"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { toMessages, type ChatMessage } from "@/lib/chat-messages"
import { bareModelId, keyedModel, parseKeyedModel } from "@/lib/model-keys"
import { useRealtime } from "@/lib/realtime"
import {
  dequeueRemoteChat,
  discardRemoteUpload,
  fetchRemoteChat,
  replyRemoteChat,
  sendRemoteChat,
  SshApiError,
  stageRemoteUpload,
  stopRemoteChat,
} from "@/lib/ssh-api"
import { useVoiceInput } from "@/lib/use-voice-input"
import { insertTranscript } from "@/lib/voice-transcribe"
import { cn } from "@/lib/utils"
import type { AskRequest } from "@/components/terminal/remote-terminal-workspace"

const CHATS_KEY = "ucch.terminal.chats"
const CHOICE_KEY = "ucch.terminal.agent"
/** Before the provider was kept: the native model alone. */
const LEGACY_MODEL_KEY = "ucch.terminal.model"

/** The harness, model and effort last sent with, in this browser: where a new conversation starts. */
function rememberedChoice(): AgentChoice {
  try {
    return parseChoice(window.localStorage.getItem(CHOICE_KEY), window.localStorage.getItem(LEGACY_MODEL_KEY))
  } catch {
    return parseChoice(null)
  }
}

function rememberChoice(choice: AgentChoice): void {
  try {
    window.localStorage.setItem(CHOICE_KEY, JSON.stringify(choice))
  } catch {
    /* not remembered */
  }
}

/** The conversation last open per server, so a reload picks it up while the server still holds it. */
function rememberedChat(hostId: string): string | null {
  try {
    const map = JSON.parse(window.localStorage.getItem(CHATS_KEY) ?? "{}") as Record<string, string>
    return typeof map[hostId] === "string" ? map[hostId] : null
  } catch {
    return null
  }
}

function rememberChat(hostId: string, chatId: string): void {
  try {
    const map = JSON.parse(window.localStorage.getItem(CHATS_KEY) ?? "{}") as Record<string, string>
    map[hostId] = chatId
    window.localStorage.setItem(CHATS_KEY, JSON.stringify(map))
  } catch {
    /* not remembered */
  }
}

const noop = () => {}

/**
 * The agent beside the terminals. It works on one server -- the focused
 * pane's, unless another is picked -- and asks before each command and
 * each file it changes. Its commands are typed into an open terminal on
 * that server, where they run in the person's own shell; with none open
 * they run out of sight. Files go over SFTP.
 *
 * Its events arrive on the person's own topic and are folded like a
 * thread's, so it draws with the session chat's own messages, composer and
 * approval card. A message sent while a turn runs waits on the server's
 * queue, shown above the box.
 */
export function RemoteChatPanel({
  hosts,
  open,
  focusedHostId,
  ask,
  terminalFor,
  hasTerminal,
  onInsert,
  onClose,
}: {
  hosts: SshHostSummary[]
  /** Shown, rather than collapsed away; it stays mounted either way. */
  open: boolean
  focusedHostId: string | null
  ask: AskRequest | null
  /** The open shell on a host the agent's commands are typed into, if any. */
  terminalFor: (hostId: string) => string | null
  hasTerminal: (hostId: string) => boolean
  onInsert: (hostId: string, command: string) => void
  onClose: () => void
}) {
  const { client } = useRealtime()
  const [pickedHostId, setPickedHostId] = React.useState<string | null>(null)
  const hostId = pickedHostId ?? focusedHostId ?? hosts[0]?.id ?? null
  const host = hosts.find((h) => h.id === hostId) ?? null

  const [chatId, setChatId] = React.useState<string | null>(null)
  const chatIdRef = React.useRef(chatId)
  chatIdRef.current = chatId
  const [events, setEvents] = React.useState<{ event: DomainEvent; receivedAt: number }[]>([])
  const [queued, setQueued] = React.useState<RemoteChatQueued[]>([])
  const [storedContext, setStoredContext] = React.useState<{ tokens: number; limit: number | null } | null>(null)
  const [loaded, setLoaded] = React.useState(false)
  const [draft, setDraft] = React.useState("")
  const [quote, setQuote] = React.useState<string | null>(null)
  const [sending, setSending] = React.useState(false)
  const [stopping, setStopping] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [historyKey, setHistoryKey] = React.useState(0)
  const scroller = React.useRef<HTMLDivElement>(null)
  const input = React.useRef<HTMLTextAreaElement | null>(null)

  // --- harness, model, effort ------------------------------------------------
  // As the session chat's composer offers them: the harnesses the person
  // can use, and the models of the one picked.
  const providers = useProviders()
  const { models, defaultModel } = useModels({ keyed: true })
  const [choice, setChoice] = React.useState<AgentChoice>({ provider: null, model: null, effort: "off" })
  const provider = choice.provider ?? providers.defaultProvider ?? "native"
  const cli = provider !== "native"
  const offMeans = provider === "claude" ? CLAUDE_DEFAULT_EFFORT : cli
  const modelKeyId = cli ? null : (parseKeyedModel(choice.model ?? defaultModel ?? "")?.keyId ?? null)
  const catalogue: ModelChoice[] = React.useMemo(() => {
    if (!cli) return modelKeyId ? models.filter((m) => m.source?.id === modelKeyId) : models
    const card = providers.cards?.[provider]
    return (card?.models ?? []).map((m) => ({
      id: m.id,
      name: m.name,
      provider: card?.label ?? provider,
      contextLength: null,
      reasoning: false,
      images: true,
    }))
  }, [cli, models, modelKeyId, providers.cards, provider])
  const activeModel = pickModel(
    choice.model,
    catalogue.map((m) => m.id),
    cli ? (catalogue[0]?.id ?? null) : defaultModel || null,
  )
  const effortLevels: readonly ReasoningEffort[] | null = React.useMemo(() => {
    if (!cli) return models.find((m) => m.id === activeModel)?.reasoning ? NATIVE_EFFORTS : null
    const levels = providers.cards?.[provider]?.models.find((m) => m.id === activeModel)?.efforts
    return levels?.length ? ["off", ...levels] : null
  }, [cli, models, activeModel, providers.cards, provider])
  const sentEffort: ReasoningEffort = effortLevels?.includes(choice.effort) ? choice.effort : "off"
  const modelKeys = React.useMemo(() => sourcesOf(models), [models])

  const chooseModelKey = (keyId: string) => {
    const under = models.filter((m) => m.source?.id === keyId)
    if (under.length === 0) return
    const ids = new Set(under.map((m) => m.id))
    const same = keyedModel(keyId, bareModelId(activeModel))
    const fallback = defaultModel ? keyedModel(keyId, bareModelId(defaultModel)) : null
    const next = ids.has(same) ? same : fallback && ids.has(fallback) ? fallback : under[0]!.id
    setChoice((c) => ({ ...c, provider: "native", model: next }))
  }

  const context = contextShown(
    events,
    storedContext,
    (cli ? cliContextWindow(provider, activeModel) : null) ??
      models.find((m) => m.id === activeModel)?.contextLength ??
      null,
  )

  // --- staged files, dictation -----------------------------------------------
  const upload = React.useCallback(async (file: File) => {
    const id = chatIdRef.current
    if (!id) throw new Error("The conversation is still opening.")
    if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name} is over 10 MB.`)
    return stageRemoteUpload(id, file)
  }, [])
  const discard = React.useCallback((uploadId: string) => {
    const id = chatIdRef.current
    return id ? discardRemoteUpload(id, uploadId) : undefined
  }, [])
  const attachments = useComposerAttachments({ upload, discard })
  const stagedRef = React.useRef(attachments.staged)
  stagedRef.current = attachments.staged

  const dictation = React.useRef<{ base: string; caret: number } | null>(null)
  const voice = useVoiceInput({
    hash: null,
    onTranscript: (text) => {
      const at = dictation.current
      if (at) setDraft(insertTranscript(at.base, at.caret, text))
    },
    onError: (message) => setError(message),
  })
  const toggleDictation = () => {
    if (voice.state === "listening") {
      voice.stop()
      return
    }
    if (voice.state !== "idle") return
    dictation.current = { base: draft, caret: input.current?.selectionStart ?? draft.length }
    setError(null)
    void voice.start()
  }

  // Opening the panel puts the cursor in the box.
  React.useEffect(() => {
    if (open) input.current?.focus()
  }, [open])

  const inTerminal = hostId ? hasTerminal(hostId) : false

  // --- which conversation is open --------------------------------------------
  // Each open bumps the token, so a late answer for one left behind is dropped.
  const opening = React.useRef(0)

  const startFresh = React.useCallback((forHost: string | null) => {
    opening.current++
    const next = crypto.randomUUID()
    setChatId(next)
    setEvents([])
    setQueued([])
    setStoredContext(null)
    setError(null)
    setChoice(rememberedChoice())
    setLoaded(true)
    if (forHost) rememberChat(forHost, next)
  }, [])

  const openChat = React.useCallback(
    (id: string, forHost: string) => {
      const token = ++opening.current
      setChatId(id)
      setLoaded(false)
      setEvents([])
      setQueued([])
      setStoredContext(null)
      setError(null)
      fetchRemoteChat(id).then(
        (history) => {
          if (token !== opening.current) return
          if (history.hostId !== forHost) {
            startFresh(null)
            return
          }
          setEvents(history.events.map((event) => ({ event, receivedAt: Date.now() })))
          setQueued(history.queued)
          setStoredContext(history.contextReading)
          // It goes on with what it was last talked to with.
          const remembered = rememberedChoice()
          setChoice({
            provider: history.provider ?? remembered.provider,
            model: history.model ?? (history.provider ? null : remembered.model),
            effort: history.effort ?? remembered.effort,
          })
          rememberChat(forHost, id)
          setLoaded(true)
        },
        // Gone with a restart or after a quiet couple of hours: start again.
        () => {
          if (token === opening.current) startFresh(null)
        },
      )
    },
    [startFresh],
  )

  // The conversation for this server: the one this browser had, if the
  // server still holds it, else a fresh one.
  React.useEffect(() => {
    if (!hostId) return
    const remembered = rememberedChat(hostId)
    if (remembered) openChat(remembered, hostId)
    else startFresh(null)
  }, [hostId, openChat, startFresh])

  React.useEffect(() => {
    if (!client || !chatId) return
    return client.onEvent(({ event }) => {
      if (event.type === "remote_chat.event" && event.chatId === chatId) {
        setEvents((current) => [...current, { event: event.event as unknown as DomainEvent, receivedAt: Date.now() }])
      } else if (event.type === "remote_chat.queue" && event.chatId === chatId) {
        setQueued(event.queued)
      }
    })
  }, [client, chatId])

  // A selection someone asked about, quoted into the next message.
  React.useEffect(() => {
    if (!ask) return
    if (ask.hostId !== hostId) setPickedHostId(ask.hostId)
    setQuote(ask.text.slice(0, 20_000))
    input.current?.focus()
  }, [ask?.token]) // eslint-disable-line react-hooks/exhaustive-deps

  const state = React.useMemo(() => toMessages(events), [events])
  const running = state.running
  const lastAnswer = [...state.messages].reverse().find((m) => m.role === "assistant")
  const commands =
    !running && lastAnswer
      ? suggestedCommands(lastAnswer.parts.map((p) => (p.kind === "text" ? p.text : "")).join("\n"))
      : []

  React.useEffect(() => {
    if (!running) setStopping(false)
  }, [running])

  React.useEffect(() => {
    const element = scroller.current
    if (element) element.scrollTop = element.scrollHeight
  }, [events.length, queued.length])

  async function send() {
    const text = draft.trim()
    if (!text || !hostId || !chatId || sending || !loaded) return
    setSending(true)
    setError(null)
    try {
      // A file still uploading holds the send until it is there.
      await attachments.settled()
      const files = stagedRef.current
      if (files.length > MAX_FILES) throw new Error(`At most ${MAX_FILES} files go with one message.`)
      const terminalId = terminalFor(hostId)
      const sent: AgentChoice = { provider, model: activeModel || null, effort: sentEffort }
      const result = await sendRemoteChat(hostId, {
        chatId,
        text,
        provider,
        ...(quote ? { selection: quote } : {}),
        ...(activeModel ? { model: activeModel } : {}),
        ...(effortLevels ? { effort: sentEffort } : {}),
        ...(terminalId ? { terminalId } : {}),
        ...(files.length
          ? {
              attachments: files.map((f) => ({ uploadId: f.uploadId!, name: f.name, mediaType: f.type, size: f.size })),
            }
          : {}),
      })
      const waiting = result.queued
      if (waiting) setQueued((current) => (current.some((q) => q.id === waiting.id) ? current : [...current, waiting]))
      rememberChat(hostId, chatId)
      rememberChoice(sent)
      setDraft("")
      setQuote(null)
      attachments.clear()
      setHistoryKey((k) => k + 1)
    } catch (e) {
      setError(
        e instanceof SshApiError && e.status === 409
          ? "Five messages are already waiting. Wait for the agent, or remove one."
          : e instanceof Error
            ? e.message
            : String(e),
      )
    } finally {
      setSending(false)
    }
  }

  function startOver() {
    if (running && chatId) void stopRemoteChat(chatId).catch(() => {})
    attachments.clear()
    startFresh(hostId)
  }

  function stop() {
    if (!chatId) return
    setStopping(true)
    stopRemoteChat(chatId).catch((e: unknown) => {
      setStopping(false)
      setError(e instanceof Error ? e.message : String(e))
    })
  }

  function dequeue(item: RemoteChatQueued) {
    if (!chatId) return
    setQueued((current) => current.filter((q) => q.id !== item.id))
    dequeueRemoteChat(chatId, item.id).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }

  return (
    <aside
      id="terminal-agent"
      aria-label="Server agent"
      className="bg-sidebar/40 @container flex h-full min-h-0 flex-col"
      {...attachments.dropProps}
    >
      <div className="flex h-8 shrink-0 items-center gap-1 border-b px-2 text-xs">
        <SparklesIcon className="text-ucch-active size-3.5 shrink-0" />
        <span className="font-medium">Agent</span>
        <span className="text-muted-foreground">on</span>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                className="hover:bg-muted flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-medium"
              />
            }
          >
            <ServerIcon className="text-muted-foreground size-3 shrink-0" />
            <span className="truncate">{host?.name ?? "a server"}</span>
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-56" align="start">
            <DropdownMenuLabel>Work on</DropdownMenuLabel>
            {hosts.map((h) => (
              <DropdownMenuItem key={h.id} onClick={() => setPickedHostId(h.id)}>
                <ServerIcon className="text-muted-foreground" />
                <span className="truncate">{h.name}</span>
                {h.id === focusedHostId && <span className="text-muted-foreground ml-auto text-[11px]">focused</span>}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="ml-auto flex shrink-0 items-center">
          <RemoteChatHistory
            hostId={hostId}
            currentChatId={chatId}
            refreshKey={historyKey}
            onOpen={(chat) => chat.id !== chatId && openChat(chat.id, chat.hostId)}
            onDeleted={(id) => id === chatId && startFresh(hostId)}
          />
          <IconButton label="New conversation" onClick={startOver}>
            <PlusIcon />
          </IconButton>
          <IconButton label="Close agent" onClick={onClose}>
            <XIcon />
          </IconButton>
        </div>
      </div>

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {!loaded ? (
          <div className="text-muted-foreground flex items-center gap-2 text-xs">
            <Loader2Icon className="size-3 animate-spin" />
            Opening the conversation…
          </div>
        ) : state.messages.length === 0 ? (
          <div className="text-muted-foreground flex flex-col gap-2 text-sm">
            <p>
              Ask about {host ? <span className="text-foreground font-medium">{host.name}</span> : "this server"}: why a
              service is down, what is filling the disk, how to set something up.
            </p>
            <p className="text-xs">
              Its commands are typed into your open terminal, so you watch them run. Select text in a terminal and
              choose <span className="text-foreground">Ask the agent</span> to quote it. Every command it wants to run,
              and every file it wants to change, waits for your approval.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-6">
            {state.messages.map((message, index) =>
              message.role === "user" ? <UserTurn key={index} message={message} /> : <Message key={index} message={message} />,
            )}
          </div>
        )}
      </div>

      {state.prompts.map((prompt) => (
        <div key={prompt.requestId} className="border-t px-2 py-2">
          <PermissionPromptCard
            prompt={prompt}
            onReply={(requestId, behavior, _message, scope) =>
              chatId ? // `always` is the skill card's, which a server chat never shows.
                replyRemoteChat(chatId, { requestId, behavior, scope: scope === "session" ? "session" : "once" }) : Promise.resolve()
            }
          />
        </div>
      ))}

      {commands.length > 0 && (
        <div className="flex flex-col gap-1 border-t px-2 py-2">
          {commands.map((command, i) => (
            <button
              key={i}
              type="button"
              onClick={() => hostId && onInsert(hostId, command)}
              title="Paste into the focused terminal (it does not press Enter)"
              className="hover:border-ucch-active/60 hover:bg-muted/50 flex items-center gap-2 rounded-md border px-2 py-1 text-left"
            >
              <TerminalIcon className="text-muted-foreground size-3.5 shrink-0" />
              <code className="truncate font-mono text-[11px]">{command.split("\n")[0]}</code>
              <span className="text-muted-foreground ml-auto shrink-0 text-[11px]">Paste</span>
            </button>
          ))}
        </div>
      )}

      <div className="shrink-0 px-2 pt-1 pb-2">
        {queued.length > 0 && (
          <div className="flex flex-col gap-1 pb-2" aria-label="Waiting to be sent">
            {queued.map((item) => (
              <div
                key={item.id}
                title="Sent when the agent finishes this turn"
                className="bg-muted text-muted-foreground flex min-w-0 items-center gap-1.5 rounded-md py-1 pr-1 pl-2 text-xs"
              >
                <ClockIcon className="size-3 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{item.text}</span>
                {item.attachments.length > 0 && (
                  <span className="flex shrink-0 items-center gap-0.5">
                    <PaperclipIcon className="size-3" />
                    {item.attachments.length}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => dequeue(item)}
                  className="hover:text-foreground shrink-0 rounded-sm p-0.5"
                >
                  <XIcon className="size-3" />
                  <span className="sr-only">Remove this queued message</span>
                </button>
              </div>
            ))}
          </div>
        )}
        {error && (
          <p role="alert" className="text-destructive mb-2 px-1 text-xs break-words">
            {error}
          </p>
        )}
        <ComposerShell
          onSubmit={() => void send()}
          className={cn(attachments.dragging && "ring-ring/50 ring-2")}
          attachments={
            <>
              {quote && (
                <div className="px-3 pt-3">
                  <div className="bg-muted/60 flex items-start gap-2 rounded-md px-2 py-1.5">
                    <QuoteIcon className="text-muted-foreground mt-0.5 size-3 shrink-0" />
                    <pre className="text-muted-foreground max-h-20 min-w-0 flex-1 overflow-hidden font-mono text-[11px] whitespace-pre-wrap">
                      {quote}
                    </pre>
                    <button
                      type="button"
                      onClick={() => setQuote(null)}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <XIcon className="size-3" />
                      <span className="sr-only">Remove the quote</span>
                    </button>
                  </div>
                </div>
              )}
              <AttachmentChips files={attachments.files} onPreview={noop} onRemove={attachments.remove} />
            </>
          }
          textarea={
            <ComposerTextarea
              ref={input}
              value={draft}
              onChange={(e) => {
                if (voice.state !== "idle") voice.abort()
                dictation.current = null
                setDraft(e.target.value)
              }}
              onPaste={attachments.onPaste}
              onKeyDown={(event) => {
                // Enter sends, and while the agent works it queues; Escape stops it.
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  void send()
                }
                if (event.key === "Escape" && running) {
                  event.preventDefault()
                  stop()
                }
              }}
              placeholder={
                !host
                  ? "Pick a server first"
                  : running
                    ? "The agent is working… Enter queues a message"
                    : `Ask about ${host.name}…`
              }
              disabled={!host || !loaded || sending}
            />
          }
          footer={
            <>
              <AttachMenu disabled={!host || !loaded || sending} onAddFiles={attachments.openPicker} />
              <MicButton
                state={voice.state}
                unavailable={voice.unavailable}
                disabled={!host || !loaded || sending}
                onClick={toggleDictation}
              />
              <input {...attachments.fileInputProps} />
              <ComposerDivider />
              <ModelSelect
                models={catalogue}
                value={activeModel}
                onChange={(id) => setChoice((c) => ({ ...c, provider, model: id }))}
                look="inline"
                disabled={sending || running}
              />
              {effortLevels && <ComposerDivider />}
              {effortLevels && (
                <EffortSelect
                  value={sentEffort}
                  levels={effortLevels}
                  offMeansDefault={offMeans}
                  onChange={(effort) => setChoice((c) => ({ ...c, effort }))}
                  look="inline"
                  disabled={sending}
                />
              )}
              <ComposerDivider />
              <ContextMeter
                tokens={context.tokens}
                limit={context.limit}
                live={context.live}
                unknown={context.unknown}
                cacheExpiresAt={context.cacheExpiresAt}
                onHandover={noop}
                handingOver={false}
                disabled
                disabledReason="The server agent does not hand over: start a new conversation instead."
              />
              <span
                className="text-muted-foreground flex min-w-0 shrink items-center gap-1 px-1 text-[11px]"
                title={
                  inTerminal
                    ? "Commands are typed into your open terminal on this server"
                    : "No terminal is open on this server: commands run in a shell of their own"
                }
              >
                <TerminalIcon className="size-3 shrink-0" />
                <span className="hidden truncate @sm:inline">{inTerminal ? "In your terminal" : "In the background"}</span>
              </span>
              <div className="ml-auto flex shrink-0 items-center gap-0.5 @lg:min-w-0 @lg:shrink">
                <ProviderSelect
                  providers={providers}
                  value={provider}
                  locked={null}
                  onChange={(id) => setChoice((c) => ({ ...c, provider: id, model: null }))}
                  modelKeys={modelKeys}
                  currentKeyId={modelKeyId}
                  onModelKey={chooseModelKey}
                  look="inline"
                  disabled={sending || running}
                />
                {running && draft.trim() && (
                  <Button
                    type="submit"
                    size="icon"
                    className="size-8 shrink-0 rounded-full"
                    disabled={sending || !loaded}
                    title="Queue this message (Enter): it is sent when the agent finishes"
                  >
                    {sending ? <Loader2Icon className="animate-spin" /> : <ArrowUpIcon />}
                    <span className="sr-only">Queue the message</span>
                  </Button>
                )}
                {running ? (
                  <Button
                    type="button"
                    size="icon"
                    variant="secondary"
                    className="size-8 shrink-0 rounded-full"
                    onClick={stop}
                    disabled={stopping}
                    title="Stop the agent (Escape)"
                  >
                    {stopping ? <Loader2Icon className="animate-spin" /> : <SquareIcon />}
                    <span className="sr-only">Stop</span>
                  </Button>
                ) : (
                  <Button
                    type="submit"
                    size="icon"
                    className="size-8 shrink-0 rounded-full"
                    disabled={!draft.trim() || sending || !host || !loaded}
                    title={attachments.uploading > 0 ? "Sends once the files are uploaded" : "Send (Enter)"}
                  >
                    {sending ? <Loader2Icon className="animate-spin" /> : <ArrowUpIcon />}
                    <span className="sr-only">Send</span>
                  </Button>
                )}
              </div>
            </>
          }
        />
      </div>
    </aside>
  )
}

/**
 * A prompt as the session chat draws it, with the terminal text it quoted
 * (which travels inside the message) as a block of its own under it rather
 * than a raw fence.
 */
function UserTurn({ message }: { message: ChatMessage }) {
  const { said, quoted } = splitTerminalQuote(message.text)
  const shown = React.useMemo(() => (quoted === null ? message : { ...message, text: said }), [message, said, quoted])
  return (
    <div className="flex flex-col items-end gap-1.5">
      {quoted !== null && (
        <pre className="text-muted-foreground max-h-32 max-w-[92%] overflow-hidden border-l-2 pl-2 font-mono text-[11px] whitespace-pre-wrap @md:max-w-[85%]">
          {quoted}
        </pre>
      )}
      <Message message={shown} />
    </div>
  )
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      onClick={onClick}
      className="text-muted-foreground hover:bg-muted hover:text-foreground flex size-6 items-center justify-center rounded-md [&_svg]:size-3.5"
    >
      {children}
      <span className="sr-only">{label}</span>
    </button>
  )
}
