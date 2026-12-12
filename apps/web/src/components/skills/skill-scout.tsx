"use client"

import * as React from "react"
import { parseSkillMd } from "@ucch/protocol/plain"
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  CompassIcon,
  GlobeIcon,
  Loader2Icon,
  PlusIcon,
  RotateCcwIcon,
  SquareIcon,
} from "lucide-react"

import { TransitionLink } from "@/lib/view-transitions"
import { InlineError } from "@/components/layout/inline-error"
import { Markdown } from "@/components/markdown"
import { Button } from "@/components/ui/button"
import { askScout, importSkill, splitScoutAnswer, type ScoutAnswer, type ScoutMessage, type SkillProposal } from "@/lib/skills-api"
import { settingsPageHref } from "@/lib/sections"
import { cn } from "@/lib/utils"

/** Kept for the tab's life, so leaving the page and coming back keeps the conversation. */
const STORAGE_KEY = "ucch:skill-scout"
/** The server takes at most this many turns; older ones fall off the front. */
const MAX_TURNS = 24

const SUGGESTIONS = [
  "What skills would help me ship a Next.js app faster?",
  "Find well-known skills for writing good commit messages and PRs.",
  "Draft a skill for reviewing database migrations before they run.",
]

const HARNESS_LABEL: Record<ScoutAnswer["harness"], string> = {
  claude: "Claude Code",
  codex: "Codex",
  native: "OpenRouter",
}

interface Stored {
  messages: ScoutMessage[]
  via: Pick<ScoutAnswer, "harness" | "web"> | null
}

function readStored(): Stored {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "null") as Stored | null
    if (parsed && Array.isArray(parsed.messages)) return parsed
  } catch {
    /* a fresh conversation */
  }
  return { messages: [], via: null }
}

/**
 * The Skills page's scout: ask what would help, and it researches and
 * drafts skills, each as a card with an Add button.
 *
 * Every answer is one ask on the person's summary agent with the whole
 * conversation sent along (`/api/account/skills/research`); Claude Code and
 * Codex search the web, OpenRouter models answer from what they know. An
 * answer can take a minute, so the wait says how long it has been and can
 * be stopped.
 */
export function SkillScout({
  existing,
  full,
  onAdded,
}: {
  /** Names already in the library, so a proposal of one reads as added. */
  existing: readonly string[]
  /** The library is at its limit: nothing more can be added. */
  full: boolean
  onAdded: (name: string) => void
}) {
  const [messages, setMessages] = React.useState<ScoutMessage[]>([])
  const [via, setVia] = React.useState<Stored["via"]>(null)
  const [draft, setDraft] = React.useState("")
  const [pending, setPending] = React.useState<{ since: number; abort: AbortController } | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [now, setNow] = React.useState(() => Date.now())
  const logRef = React.useRef<HTMLDivElement>(null)
  const inputRef = React.useRef<HTMLTextAreaElement>(null)
  const restored = React.useRef(false)

  // Restored after mount, so the first paint matches the server's.
  React.useEffect(() => {
    const stored = readStored()
    setMessages(stored.messages)
    setVia(stored.via)
    restored.current = true
  }, [])
  React.useEffect(() => {
    if (!restored.current) return
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ messages, via } satisfies Stored))
    } catch {
      /* not kept: the conversation still works */
    }
  }, [messages, via])

  // The wait's clock.
  React.useEffect(() => {
    if (!pending) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [pending])

  // Newest at the bottom, in view.
  React.useEffect(() => {
    const log = logRef.current
    if (log) log.scrollTo({ top: log.scrollHeight, behavior: "smooth" })
  }, [messages.length, pending])

  // A stopped page stops its question.
  React.useEffect(() => () => pending?.abort.abort(), [pending])

  async function send(text: string, history = messages) {
    const question = text.trim()
    if (!question || pending) return
    const next = [...history, { role: "user" as const, text: question }].slice(-MAX_TURNS)
    setMessages(next)
    setDraft("")
    setError(null)
    const abort = new AbortController()
    setPending({ since: Date.now(), abort })
    setNow(Date.now())
    try {
      const answer = await askScout(next, abort.signal)
      setMessages((current) => [...current, { role: "assistant", text: answer.text }])
      setVia({ harness: answer.harness, web: answer.web })
    } catch (e) {
      if (!abort.signal.aborted) setError(e instanceof Error ? e.message : String(e))
    } finally {
      setPending(null)
      inputRef.current?.focus()
    }
  }

  /** Asks the last question again, after a failure. */
  function retry() {
    const last = messages.at(-1)
    if (last?.role !== "user") return
    void send(last.text, messages.slice(0, -1))
  }

  function clear() {
    pending?.abort.abort()
    setMessages([])
    setError(null)
  }

  const waited = pending ? Math.max(0, Math.round((now - pending.since) / 1000)) : 0

  return (
    <section
      aria-labelledby="skill-scout-heading"
      className="bg-card flex min-w-0 flex-col overflow-hidden rounded-xl border lg:sticky lg:top-4 lg:max-h-[calc(100svh-6rem)]"
    >
      <div className="flex items-start justify-between gap-3 border-b px-4 py-3">
        <div className="min-w-0">
          <h2 id="skill-scout-heading" className="flex items-center gap-2 text-sm font-semibold">
            <CompassIcon className="text-ucch-active size-4" aria-hidden />
            Skill scout
          </h2>
          <p className="text-muted-foreground mt-0.5 text-xs">
            {via ? (
              <span className="inline-flex items-center gap-1">
                {HARNESS_LABEL[via.harness]}
                {via.web ? (
                  <>
                    {" "}
                    · <GlobeIcon className="size-3" aria-hidden /> searches the web
                  </>
                ) : (
                  " · no web search"
                )}
              </span>
            ) : (
              <>
                Researches and drafts skills on your{" "}
                <TransitionLink href={settingsPageHref("preferences")} className="hover:text-foreground underline underline-offset-2">
                  summary agent
                </TransitionLink>
                .
              </>
            )}
          </p>
        </div>
        {messages.length > 0 && (
          <Button variant="ghost" size="sm" className="text-muted-foreground -mr-2 shrink-0" onClick={clear}>
            <RotateCcwIcon />
            New chat
          </Button>
        )}
      </div>

      <div
        ref={logRef}
        role="log"
        aria-live="polite"
        aria-label="Conversation with the skill scout"
        className="flex min-h-64 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4"
      >
        {messages.length === 0 && !pending ? (
          <div className="flex flex-1 flex-col justify-end gap-3">
            <p className="text-muted-foreground text-sm text-pretty">
              Tell it what you work on or what keeps going wrong. It looks for skills that would help and drafts them,
              ready to add.
            </p>
            <ul className="flex flex-col gap-1.5">
              {SUGGESTIONS.map((s) => (
                <li key={s}>
                  <button
                    type="button"
                    onClick={() => void send(s)}
                    className="hover:bg-muted/60 hover:border-border-strong w-full rounded-lg border px-3 py-2 text-left text-xs leading-relaxed transition-colors"
                  >
                    {s}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          messages.map((m, i) =>
            m.role === "user" ? (
              <div key={i} className="bg-muted ml-8 self-end rounded-2xl rounded-br-md px-3 py-2 text-sm whitespace-pre-wrap">
                {m.text}
              </div>
            ) : (
              <ScoutReply key={i} text={m.text} existing={existing} full={full} onAdded={onAdded} />
            ),
          )
        )}
        {pending && (
          <div className="text-muted-foreground flex items-center gap-2 text-sm" role="status">
            <Loader2Icon className="size-3.5 animate-spin" aria-hidden />
            <span>
              {via?.web === false ? "Thinking" : "Researching"}… <span className="tabular-nums">{waited}s</span>
            </span>
            <Button variant="ghost" size="sm" className="ml-auto h-6 px-2 text-xs" onClick={() => pending.abort.abort()}>
              <SquareIcon className="size-3" />
              Stop
            </Button>
          </div>
        )}
        {error && (
          <div className="flex flex-col items-start gap-2">
            <InlineError>{error}</InlineError>
            <Button variant="outline" size="sm" onClick={retry}>
              <RotateCcwIcon />
              Try again
            </Button>
          </div>
        )}
      </div>

      <form
        className="border-t p-3"
        onSubmit={(e) => {
          e.preventDefault()
          void send(draft)
        }}
      >
        <div className="border-input focus-within:border-ring focus-within:ring-ring/50 flex items-end gap-2 rounded-xl border px-3 py-2 focus-within:ring-2 dark:bg-input/30">
          <label htmlFor="skill-scout-input" className="sr-only">
            Ask the skill scout
          </label>
          <textarea
            id="skill-scout-input"
            ref={inputRef}
            rows={2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void send(draft)
              }
            }}
            placeholder="Ask for skills, or describe your work…"
            className="placeholder:text-muted-foreground field-sizing-content max-h-40 min-h-10 min-w-0 flex-1 resize-none bg-transparent py-1 text-sm outline-none"
          />
          <Button type="submit" size="icon-sm" disabled={!draft.trim() || pending !== null} aria-label="Send" className="rounded-full">
            <ArrowUpIcon />
          </Button>
        </div>
      </form>
    </section>
  )
}

/** One answer: its prose, with each proposed skill as a card in place. */
function ScoutReply({
  text,
  existing,
  full,
  onAdded,
}: {
  text: string
  existing: readonly string[]
  full: boolean
  onAdded: (name: string) => void
}) {
  const parts = React.useMemo(() => splitScoutAnswer(text, parseSkillMd), [text])
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {parts.map((part, i) =>
        part.kind === "text" ? (
          <Markdown key={i} className="[&_a]:break-all">
            {part.text}
          </Markdown>
        ) : (
          <ProposalCard key={i} proposal={part.proposal} added={existing.includes(part.proposal.name)} full={full} onAdded={onAdded} />
        ),
      )}
    </div>
  )
}

/**
 * A skill the scout drafted: its name and when it applies, the instructions
 * a click away, and Add -- which imports it as the SKILL.md it is.
 */
function ProposalCard({
  proposal,
  added,
  full,
  onAdded,
}: {
  proposal: SkillProposal
  added: boolean
  full: boolean
  onAdded: (name: string) => void
}) {
  const [open, setOpen] = React.useState(false)
  const [adding, setAdding] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const bodyId = React.useId()

  async function add() {
    setAdding(true)
    setError(null)
    try {
      const created = await importSkill(proposal.skillMd, `${proposal.name}.md`)
      onAdded(created.name)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setAdding(false)
    }
  }

  return (
    <article className="bg-background rounded-lg border">
      <div className="flex items-start gap-3 p-3">
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-mono text-sm font-medium">{proposal.name}</h3>
          <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">{proposal.description}</p>
        </div>
        {added ? (
          <span className="text-ucch-active flex shrink-0 items-center gap-1 text-xs font-medium">
            <CheckIcon className="size-3.5" aria-hidden />
            Added
          </span>
        ) : (
          <Button size="sm" variant="outline" className="shrink-0" disabled={adding || full} onClick={() => void add()}>
            {adding ? <Loader2Icon className="animate-spin" /> : <PlusIcon />}
            Add
          </Button>
        )}
      </div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((o) => !o)}
        className="text-muted-foreground hover:text-foreground flex w-full items-center gap-1 border-t px-3 py-1.5 text-left text-2xs transition-colors"
      >
        <ChevronDownIcon className={cn("size-3 transition-transform", open && "rotate-180")} aria-hidden />
        {open ? "Hide instructions" : "Show instructions"}
      </button>
      {open && (
        <pre id={bodyId} className="text-muted-foreground max-h-64 overflow-auto border-t px-3 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap">
          {proposal.body}
        </pre>
      )}
      {error && (
        <div className="border-t px-3 py-2">
          <InlineError>{error}</InlineError>
        </div>
      )}
    </article>
  )
}
