"use client"

import * as React from "react"
import { useSearchParams } from "next/navigation"
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react"
import type { Command, Enquiry } from "@ucch/protocol"

import { ChoicePromptCard } from "@/components/choice-prompt"
import { EnvPermissionCard } from "@/components/env/env-permission-card"
import { Markdown } from "@/components/markdown"
import { PermissionPromptCard } from "@/components/permission-prompt"
import { PlanQuestionsCard } from "@/components/plan-questions"
import { PlanReadyCard } from "@/components/plan-ready"
import type { ProviderCard, ProviderId } from "@/lib/providers-api"
import { useEnquiries } from "@/lib/queries/workspace-sessions"
import { qk } from "@/lib/query-keys"
import { useRealtime } from "@/lib/realtime"
import { projectHref } from "@/lib/sections"
import { useInvalidate } from "@/lib/use-invalidate"
import { TransitionLink, useTransitionRouter } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"

/**
 * What the project's other sessions wait on a person for, above the
 * Orchestrator's box: the same cards their own chats show, one at a time. An
 * answer goes to the session that asked, which carries on with it; answered
 * there instead, the card goes from here.
 */
export function EnquiryStack({
  projectHash,
  projectId,
  threadId,
  cards,
}: {
  projectHash: string
  projectId: string
  /** The Orchestrator's own session: its chat shows its own questions. */
  threadId: string
  cards: Record<ProviderId, ProviderCard> | null
}) {
  const ws = useWorkspaceHash()
  const router = useTransitionRouter()
  const invalidate = useInvalidate()
  const { client } = useRealtime()
  const { data } = useEnquiries(projectHash)
  /** Answered here; the list that still has them was read before. */
  const [answered, setAnswered] = React.useState<ReadonlySet<string>>(() => new Set())
  const asked = useSearchParams().get("enquiry")
  const [picked, setPicked] = React.useState<string | null>(asked)
  React.useEffect(() => {
    if (asked) setPicked(asked)
  }, [asked])

  const open = (data ?? []).filter((enquiry) => enquiry.session.id !== threadId && !answered.has(enquiry.id))
  const at = Math.max(0, open.findIndex((enquiry) => enquiry.id === picked))
  const enquiry = open[at]
  if (!enquiry) return null

  const href = projectHref(ws, "project", projectHash, enquiry.session.hash)
  const openSession = () => router.push(href)
  const step = (by: number) => setPicked(open[(at + by + open.length) % open.length]!.id)

  /** Sends the answer to its session. Refused (somebody else was first), the card says so and the list is read again. */
  async function answer(command: Command) {
    if (!client) throw new Error("Not connected to the server. Try again in a moment.")
    try {
      await client.dispatch(command)
      setAnswered((current) => new Set(current).add(enquiry!.id))
    } finally {
      invalidate(qk.sessions.all)
    }
  }

  return (
    <section aria-label="Questions from sessions" data-testid="enquiry-stack" className="flex flex-col gap-1.5">
      <header className="text-muted-foreground flex min-w-0 items-center gap-1.5 px-1 text-xs">
        <span className="shrink-0">From</span>
        <TransitionLink href={href} className="text-foreground min-w-0 truncate font-medium underline-offset-2 hover:underline">
          {enquiry.session.title}
        </TransitionLink>
        {open.length > 1 && (
          <span className="ml-auto flex shrink-0 items-center gap-0.5 tabular-nums">
            <Step label="Previous question" onClick={() => step(-1)}>
              <ChevronLeftIcon className="size-3.5" />
            </Step>
            {at + 1} of {open.length}
            <Step label="Next question" onClick={() => step(1)}>
              <ChevronRightIcon className="size-3.5" />
            </Step>
          </span>
        )}
      </header>
      <Card key={enquiry.id} enquiry={enquiry} projectHash={projectHash} projectId={projectId} cards={cards} answer={answer} openSession={openSession} onAnswered={() => invalidate(qk.sessions.all, qk.keys.all)} />
    </section>
  )
}

function Step({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className="hover:bg-accent hover:text-foreground focus-visible:ring-ring grid size-6 place-items-center rounded-md outline-none focus-visible:ring-2 pointer-coarse:size-10"
    >
      {children}
    </button>
  )
}

function Card({
  enquiry: { ask, session },
  projectHash,
  projectId,
  cards,
  answer,
  openSession,
  onAnswered,
}: {
  enquiry: Enquiry
  projectHash: string
  projectId: string
  cards: Record<ProviderId, ProviderCard> | null
  answer: (command: Command) => Promise<void>
  openSession: () => void
  onAnswered: () => void
}) {
  const threadId = session.id
  switch (ask.kind) {
    case "questions":
      return (
        <PlanQuestionsCard
          questions={ask.questions}
          onSubmit={(text) => answer({ type: "thread.send", threadId, text, answersTurnId: ask.turnId, ...(ask.draft ? { plan: "draft" as const } : {}) })}
          onDismiss={openSession}
        />
      )
    case "plan":
      return (
        <>
          <details className="composer-glass rounded-lg border px-3 py-2 text-xs">
            <summary className="cursor-pointer font-medium">Read the plan</summary>
            <div className="mt-2 max-h-[40vh] overflow-y-auto [scrollbar-width:thin]">
              <Markdown>{ask.plan}</Markdown>
            </div>
          </details>
          <PlanReadyCard onRun={() => answer({ type: "thread.send", threadId, text: "Run the plan.", plan: "run", answersTurnId: ask.turnId })} onRefine={openSession} />
        </>
      )
    case "permission":
      return (
        <PermissionPromptCard
          prompt={ask.prompt}
          onReply={(requestId, behavior, message, scope) =>
            answer({ type: "thread.permission_reply", threadId, requestId, behavior, ...(message ? { message } : {}), ...(scope ? { scope } : {}) })
          }
        />
      )
    case "choice":
      return (
        <ChoicePromptCard
          choice={ask.choice}
          cards={cards}
          projectId={projectId}
          onReply={(requestId, optionId, { model, at }) =>
            answer({ type: "thread.choice_reply", threadId, requestId, optionId, ...(model ? { model } : {}), ...(at ? { at } : {}) })
          }
        />
      )
    case "env":
      return <EnvPermissionCard request={ask.request} projectHash={projectHash} onAnswered={onAnswered} />
    case "run":
      return (
        <div className="border-ucch-active/50 composer-glass flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-xs">
          <span>This session&apos;s run is paused and needs you.</span>
          <button type="button" onClick={openSession} className="text-ucch-active font-medium underline-offset-2 hover:underline">
            Open session
          </button>
        </div>
      )
  }
}
