"use client"

import * as React from "react"
import { ChevronLeftIcon, ChevronRightIcon, Loader2Icon, MessageCircleQuestionIcon, SendIcon, XIcon } from "lucide-react"
import { planAnswersText, type PlanAnswer, type PlanQuestion } from "@ucch/protocol/plain"

import { Button } from "@/components/ui/button"

/**
 * Plan mode's questions, above the composer: the agent's draft ended with
 * `<plan_questions>`, and this is the form to answer them, one question at
 * a time -- a single choice (radios), several (checkboxes), or free text.
 * Every question also takes a typed answer; one left alone means "your
 * recommendation". Sending writes the answers as the next draft message.
 */
export function PlanQuestionsCard({
  questions,
  onSubmit,
  onDismiss,
}: {
  questions: PlanQuestion[]
  onSubmit: (text: string) => Promise<void>
  onDismiss: () => void
}) {
  const formId = React.useId()
  const [index, setIndex] = React.useState(0)
  // Recommended options start picked, so "Send" alone takes the recommendations.
  const [answers, setAnswers] = React.useState<PlanAnswer[]>(() =>
    questions.map((q) => ({ picked: [...q.recommended], text: "" })),
  )
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const question = questions[index]!
  const answer = answers[index]!
  const last = index === questions.length - 1
  const name = `${formId}-q${index}`

  const update = (patch: Partial<PlanAnswer>) =>
    setAnswers((current) => current.map((a, i) => (i === index ? { ...a, ...patch } : a)))

  const toggle = (label: string, checked: boolean) => {
    if (question.type === "select") update({ picked: checked ? [label] : [] })
    else update({ picked: checked ? [...answer.picked, label] : answer.picked.filter((l) => l !== label) })
  }

  const submit = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await onSubmit(planAnswersText(questions, answers))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  return (
    <form
      aria-label="The agent's questions"
      data-testid="plan-questions"
      className="border-ucch-active/50 bg-ucch-active/5 flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-xs accent-ucch-active"
      onSubmit={(e) => {
        e.preventDefault()
        if (last) void submit()
        else setIndex(index + 1)
      }}
    >
      <div className="flex items-start gap-2">
        <MessageCircleQuestionIcon className="text-ucch-active mt-0.5 size-3.5 shrink-0" />
        <fieldset className="flex min-w-0 flex-1 flex-col gap-1.5" disabled={busy}>
          <legend className="flex w-full items-start justify-between gap-2 font-medium">
            <span>{question.question}</span>
            {questions.length > 1 && (
              <span className="text-muted-foreground shrink-0 font-normal tabular-nums">
                {index + 1}/{questions.length}
              </span>
            )}
          </legend>
          {question.type === "multi" && <span className="text-muted-foreground -mt-1">Pick any.</span>}
          {question.options.length > 0 && (
            <div className="flex flex-col gap-1 pt-0.5">
              {question.options.map((option) => (
                <label key={option.label} className="hover:bg-muted/60 flex cursor-pointer items-start gap-2 rounded px-1 py-0.5">
                  <input
                    type={question.type === "multi" ? "checkbox" : "radio"}
                    name={name}
                    value={option.label}
                    className="mt-0.5 shrink-0"
                    checked={answer.picked.includes(option.label)}
                    onChange={(e) => toggle(option.label, e.target.checked)}
                  />
                  <span className="min-w-0">
                    {option.label}
                    {question.recommended.includes(option.label) && (
                      <span className="text-ucch-active ml-1.5">Recommended</span>
                    )}
                    {option.description && <span className="text-muted-foreground block">{option.description}</span>}
                  </span>
                </label>
              ))}
            </div>
          )}
          <input
            type="text"
            aria-label={question.options.length ? "Or type your own answer" : "Your answer"}
            placeholder={question.options.length ? "Or type your own answer…" : (question.placeholder ?? "Your answer… (empty: the agent decides)")}
            className="border-input bg-background focus-visible:ring-ring/50 h-7 rounded-md border px-2 outline-none focus-visible:ring-2"
            value={answer.text}
            onChange={(e) => update({ text: e.target.value })}
          />
        </fieldset>
        <button
          type="button"
          aria-label="Answer in the chat instead"
          title="Answer in the chat instead"
          className="text-muted-foreground hover:text-foreground -mt-0.5 shrink-0 rounded p-0.5"
          onClick={onDismiss}
        >
          <XIcon className="size-3.5" />
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 pl-5.5">
        {index > 0 && (
          <Button type="button" size="sm" variant="outline" className="h-7 gap-1 text-xs" disabled={busy} onClick={() => setIndex(index - 1)}>
            <ChevronLeftIcon className="size-3.5" />
            Back
          </Button>
        )}
        {last ? (
          <Button type="submit" size="sm" className="h-7 gap-1.5 text-xs" disabled={busy}>
            {busy ? <Loader2Icon className="size-3.5 animate-spin" /> : <SendIcon className="size-3.5" />}
            Send answers
          </Button>
        ) : (
          <Button type="submit" size="sm" className="h-7 gap-1 text-xs" disabled={busy}>
            Next
            <ChevronRightIcon className="size-3.5" />
          </Button>
        )}
        {!last && (
          <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" disabled={busy} onClick={() => void submit()}>
            Send now
          </Button>
        )}
      </div>
      {error && <p className="text-destructive">{error}</p>}
    </form>
  )
}
