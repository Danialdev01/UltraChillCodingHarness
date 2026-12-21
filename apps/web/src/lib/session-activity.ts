"use client"

import { useSyncExternalStore } from "react"

import type { ChatMessage, ToolPart } from "@/lib/chat-messages"
import { isShellCall, isSubagentCall } from "@/lib/chat-messages"
import { agentsStillOut, type LineageEntry } from "@/lib/subagent-lineage"

/**
 * Whether a session has really finished, and what is still out if not.
 *
 * A turn ending is not the session finishing: a background subagent goes on
 * working, a subagent cut off by a restart can be sent on again by a message
 * (its run in the transcript still reads failed, but its session is busy),
 * a message to another session waits for that one to be free, and a call
 * the turn never got a result for may have done anything. The chat reads
 * "done" only when none of these is left.
 */

/** A session of the project, as `GET /api/projects/:hash/threads` lists it. */
export type ChildSession = {
  id: string
  hash: string | null
  title: string
  status: string
  parentThreadId?: string | null
}

export type OutstandingAgent = {
  /** The child session's hash, or the run's id when it has none. */
  key: string
  label: string
  hash: string | null
}

export interface OutstandingWork {
  /** Subagents still working, from the transcript or from their own sessions. */
  agents: OutstandingAgent[]
  /** Messages this session sent to another one that have not been delivered yet. */
  undelivered: number
  /** Calls of the newest turn that it ended without a result for. */
  unfinished: { commands: number; calls: number }
}

/** A child session in these states has work queued or under way. */
const BUSY = new Set(["queued", "running", "cancelling", "paused"])

/** The server stops delivering automatically at this depth (agent-messaging.ts). */
const MAX_MESSAGE_DEPTH = 8

export function outstandingWork(input: {
  threadId: string | null
  messages: readonly ChatMessage[]
  lineage: readonly LineageEntry[]
  sessions: readonly ChildSession[] | null
}): OutstandingWork {
  const agents = new Map<string, OutstandingAgent>()
  for (const entry of agentsStillOut(input.lineage)) {
    const key = entry.run.childHash ?? entry.run.id
    agents.set(key, { key, label: entry.run.description ?? entry.run.agent, hash: entry.run.childHash ?? null })
  }
  if (input.threadId) {
    for (const child of input.sessions ?? []) {
      if (child.parentThreadId !== input.threadId || !BUSY.has(child.status)) continue
      const key = child.hash ?? child.id
      if (agents.has(key)) continue
      // Named as the transcript named it, when it is there.
      const named = input.lineage.find((entry) => entry.run.childHash && entry.run.childHash === child.hash)
      agents.set(key, { key, label: named?.run.description ?? child.title, hash: child.hash })
    }
  }

  let undelivered = 0
  for (const message of input.messages) {
    const sent = message.agentMessage
    if (sent?.direction === "to" && !sent.delivered && sent.depth < MAX_MESSAGE_DEPTH) undelivered++
  }

  const unfinished = { commands: 0, calls: 0 }
  const newest = input.messages.findLast((message) => message.role === "assistant" && message.turnId)
  if (newest && !newest.streaming) {
    for (const part of newest.parts) {
      if (part.kind !== "tool" || !(part as ToolPart).unfinished || isSubagentCall(part.name)) continue
      if (isShellCall(part.name)) unfinished.commands++
      else unfinished.calls++
    }
  }

  return { agents: [...agents.values()], undelivered, unfinished }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** True when something is still under way: the session is not finished. */
export function stillWorking(work: OutstandingWork): boolean {
  return work.agents.length > 0 || work.undelivered > 0
}

/**
 * What is left, in a line: "1 subagent still working · 1 command ended
 * without a result". Null when nothing is.
 */
export function describeOutstanding(work: OutstandingWork): string | null {
  const parts: string[] = []
  if (work.agents.length) parts.push(`${plural(work.agents.length, "subagent")} still working`)
  if (work.undelivered) parts.push(`${plural(work.undelivered, "message")} waiting to be delivered`)
  const { commands, calls } = work.unfinished
  if (commands) parts.push(`${plural(commands, "command")} ended without a result`)
  if (calls) parts.push(`${plural(calls, "tool call")} ended without a result`)
  return parts.length ? parts.join(" · ") : null
}

export type SessionTone = "active" | "waiting" | "success" | "warning" | "danger" | "muted"

export interface SessionStatusView {
  label: string
  /** The line under it: what is left, or why it ended as it did. Null for none. */
  detail: string | null
  tone: SessionTone
  /** Something is still under way: the dot pulses. */
  live: boolean
}

/**
 * The session's status, in the order that matters to the person: a question
 * for them first, then work under way, then how the newest turn ended.
 */
export function sessionStatus(input: {
  running: boolean
  /** The sent message still waits for a slot: nothing runs yet. */
  queued?: boolean
  awaitingInput: boolean
  paused: boolean
  messages: readonly ChatMessage[]
  work: OutstandingWork
}): SessionStatusView {
  const { work } = input
  const outstanding = describeOutstanding(work)
  if (input.awaitingInput) return { label: "Needs your answer", detail: "The agent is waiting on a prompt below.", tone: "waiting", live: true }
  if (input.queued) return { label: "Queued", detail: "It starts by itself once the server has room.", tone: "waiting", live: false }
  if (input.running) return { label: "Working", detail: outstanding, tone: "active", live: true }
  if (input.paused) return { label: "Paused", detail: "It continues by itself.", tone: "waiting", live: false }
  if (work.agents.length) return { label: `Waiting on ${plural(work.agents.length, "subagent")}`, detail: work.agents.map((agent) => agent.label).join(", "), tone: "active", live: true }
  if (work.undelivered) return { label: "Message pending", detail: outstanding, tone: "active", live: true }

  const newest = input.messages.findLast((message) => message.role === "assistant" && message.turnId)
  if (!newest) return { label: "Idle", detail: null, tone: "muted", live: false }
  if (newest.error) return { label: "Failed", detail: newest.error, tone: "danger", live: false }
  if (work.unfinished.commands || work.unfinished.calls) return { label: "Ended with problems", detail: outstanding, tone: "warning", live: false }
  switch (newest.stopReason) {
    case "cancelled":
      return { label: "Stopped", detail: null, tone: "muted", live: false }
    case "interrupted":
      return { label: "Cut off", detail: "The turn did not finish.", tone: "warning", live: false }
    case "paused":
      return { label: "Paused", detail: "It continues by itself.", tone: "waiting", live: false }
  }
  if (newest.gate && !newest.gate.passed) return { label: "Done, checks failing", detail: null, tone: "warning", live: false }
  return { label: "Done", detail: null, tone: "success", live: false }
}

/**
 * The chat's reading, for the session card beside it and the strip above the
 * composer. Published by the chat as the lineage is: one chat is mounted at
 * a time, so one reading is enough.
 */
export interface SessionActivity {
  status: SessionStatusView
  work: OutstandingWork
}

let current: SessionActivity | null = null
const listeners = new Set<() => void>()

export function publishSessionActivity(next: SessionActivity | null) {
  if (sameActivity(current, next)) return
  current = next
  for (const listener of listeners) listener()
}

export function useSessionActivity(): SessionActivity | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => current,
    () => null,
  )
}

function sameActivity(a: SessionActivity | null, b: SessionActivity | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.status.label === b.status.label &&
    a.status.detail === b.status.detail &&
    a.status.tone === b.status.tone &&
    a.status.live === b.status.live &&
    a.work.undelivered === b.work.undelivered &&
    a.work.unfinished.commands === b.work.unfinished.commands &&
    a.work.unfinished.calls === b.work.unfinished.calls &&
    a.work.agents.length === b.work.agents.length &&
    a.work.agents.every((agent, i) => agent.key === b.work.agents[i]!.key && agent.label === b.work.agents[i]!.label)
  )
}
