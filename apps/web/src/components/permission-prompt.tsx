"use client"

import * as React from "react"
import { CheckCheckIcon, CheckIcon, DatabaseIcon, FolderIcon, Loader2Icon, ShieldAlertIcon, XIcon, ZapIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { summariseInput, type PermissionPrompt } from "@/lib/chat-messages"

/**
 * The agent's permission question, above the composer -- the native loop's
 * and Claude Code's alike.
 *
 * The turn is blocked on it: the CLI has paused a tool call its permission
 * mode does not cover and will not move until someone answers, so this is
 * the one thing on the page that needs attention. It sits where the
 * progress line sits, for the same reason -- it is about the turn, not the
 * draft -- and goes when the answer is recorded, from this tab or another.
 *
 * Allow runs the call exactly as shown; the arguments are echoed back to
 * the CLI unchanged. Allow All does the same and stops asking on this chat
 * until the server restarts. Deny hands the model the reason typed here, or
 * a plain refusal, as the tool's error so it can take another route.
 *
 * SQL an agent wants to run on a saved database connection (`db_query`)
 * gets its own face: the connection, and the SQL in full. It has no Allow
 * All -- the server asks about every statement that may write, whatever
 * else this chat allows.
 *
 * A skill in Permission mode (`use_skill`) is asked for by name: Once, for
 * This session, Always (the skill goes to Auto), or Deny. No Allow All.
 */
export function PermissionPromptCard({
  prompt,
  onReply,
}: {
  prompt: PermissionPrompt
  onReply: (
    requestId: string,
    behavior: "allow" | "deny",
    message?: string,
    scope?: "once" | "session" | "always",
  ) => Promise<void>
}) {
  const [busy, setBusy] = React.useState<"allow" | "allow_all" | "always" | "deny" | null>(null)
  const [reason, setReason] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const summary = summariseInput(prompt.input)
  const detail = formatInput(prompt.input)
  const sql = sqlRequest(prompt)
  const skill = skillRequest(prompt)

  const reply = async (choice: "allow" | "allow_all" | "always" | "deny") => {
    if (busy) return
    setBusy(choice)
    setError(null)
    try {
      if (choice === "allow_all") await onReply(prompt.requestId, "allow", undefined, "session")
      else if (choice === "always") await onReply(prompt.requestId, "allow", undefined, "always")
      else if (choice === "allow" && skill) await onReply(prompt.requestId, "allow", undefined, "once")
      else await onReply(prompt.requestId, choice, choice === "deny" ? reason.trim() || undefined : undefined)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setBusy(null)
    }
    // On success the prompt leaves the state and this unmounts; resetting
    // `busy` here would flash the buttons back for a frame first.
  }

  return (
    <div
      role="alertdialog"
      aria-label={
        sql
          ? `SQL on ${sql.connection} needs your approval`
          : skill
            ? `The skill ${skill.name} needs your approval`
            : `${prompt.toolName} needs your approval`
      }
      className="border-ucch-active/50 composer-glass flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-xs"
    >
      {sql ? (
        <div className="flex min-w-0 items-center gap-2">
          <DatabaseIcon className="text-ucch-active size-3.5 shrink-0" />
          <span className="min-w-0 truncate font-medium">
            The agent wants to change data on <span className="font-mono">{sql.connection}</span>
          </span>
          <span className="text-muted-foreground shrink-0">
            {[sql.engine, sql.database, sql.statements > 1 ? `${sql.statements} statements` : null]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </div>
      ) : skill ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2">
          <FolderIcon className="text-ucch-active size-3.5 shrink-0" />
          <span className="min-w-0 font-medium wrap-anywhere">
            The agent wants to use the skill <span className="font-mono">{skill.name}</span>
          </span>
          {skill.trigger && <span className="text-muted-foreground font-mono">/{skill.trigger}</span>}
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <ShieldAlertIcon className="text-ucch-active size-3.5 shrink-0" />
          <span className="font-medium">
            The agent wants to run <span className="font-mono">{prompt.toolName}</span>
          </span>
          {prompt.description && (
            <span className="text-muted-foreground truncate">— {prompt.description}</span>
          )}
        </div>
      )}

      {/* The command itself, in full: a person approving `rm -rf` should
          see the whole line, not the first 80 characters of it. */}
      {skill ? (
        skill.description && <p className="text-muted-foreground max-h-40 overflow-auto">{skill.description}</p>
      ) : (
        <pre
          className={`bg-muted/50 overflow-auto rounded p-2 font-mono whitespace-pre-wrap ${sql ? "max-h-72" : "max-h-40"}`}
        >
          {sql ? sql.text : detail || summary || "(no arguments)"}
        </pre>
      )}

      <div className="flex flex-col gap-2 @md:flex-row @md:items-center">
        <input
          type="text"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && reason.trim()) {
              e.preventDefault()
              void reply("deny")
            }
          }}
          placeholder="Tell the agent what to do instead (optional, sent on Deny)"
          aria-label="Reason for denying"
          className="bg-background placeholder:text-muted-foreground min-w-0 flex-1 rounded-md border px-2 py-1.5 text-xs outline-none focus-visible:ring-1"
          disabled={busy !== null}
        />
        <div className="flex shrink-0 flex-wrap justify-end gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1 text-xs"
            onClick={() => void reply("deny")}
            disabled={busy !== null}
          >
            {busy === "deny" ? <Loader2Icon className="animate-spin" /> : <XIcon />}
            Deny
          </Button>
          {skill && (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1 text-xs"
                onClick={() => void reply("allow_all")}
                disabled={busy !== null}
                title="Use this skill without asking again in this session"
              >
                {busy === "allow_all" ? <Loader2Icon className="animate-spin" /> : <CheckCheckIcon />}
                This session
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1 text-xs"
                onClick={() => void reply("always")}
                disabled={busy !== null}
                title="Set this skill to Auto, so it never asks"
              >
                {busy === "always" ? <Loader2Icon className="animate-spin" /> : <ZapIcon />}
                Always
              </Button>
            </>
          )}
          {!sql && !skill && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 text-xs"
              onClick={() => void reply("allow_all")}
              disabled={busy !== null}
              title="Allow this and everything else the agent asks in this chat, until the server restarts"
            >
              {busy === "allow_all" ? <Loader2Icon className="animate-spin" /> : <CheckCheckIcon />}
              Allow All
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1 text-xs"
            onClick={() => void reply("allow")}
            disabled={busy !== null}
            autoFocus
          >
            {busy === "allow" ? <Loader2Icon className="animate-spin" /> : <CheckIcon />}
            {sql ? "Run SQL" : skill ? "Once" : "Allow"}
          </Button>
        </div>
      </div>

      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

/** A `db_query` approval's facts, or null for any other prompt. */
function sqlRequest(
  prompt: PermissionPrompt,
): { connection: string; engine: string | null; database: string | null; statements: number; text: string } | null {
  if (prompt.toolName !== "db_query") return null
  const input = prompt.input
  if (typeof input !== "object" || input === null) return null
  const record = input as Record<string, unknown>
  if (typeof record.sql !== "string") return null
  return {
    connection: typeof record.connection === "string" ? record.connection : "a database",
    engine: typeof record.engine === "string" ? record.engine : null,
    database: typeof record.database === "string" ? record.database : null,
    statements: typeof record.statements === "number" ? record.statements : 1,
    text: record.sql,
  }
}

/** A `use_skill` approval's facts (Permission mode), or null for any other prompt. */
function skillRequest(prompt: PermissionPrompt): { name: string; description: string | null; trigger: string | null } | null {
  if (prompt.toolName !== "use_skill") return null
  const input = prompt.input
  if (typeof input !== "object" || input === null) return null
  const record = input as Record<string, unknown>
  if (typeof record.skill !== "string") return null
  return {
    name: record.skill,
    description: typeof record.description === "string" ? record.description : null,
    trigger: typeof record.trigger === "string" ? record.trigger : null,
  }
}

/**
 * What a reader needs to judge the call. A shell command is the command
 * line; anything else is its arguments, pretty-printed.
 */
function formatInput(input: unknown): string {
  if (typeof input === "string") return input
  if (typeof input !== "object" || input === null) return ""
  const record = input as Record<string, unknown>
  if (typeof record.command === "string") return record.command
  try {
    return JSON.stringify(input, null, 2) ?? ""
  } catch {
    return String(input)
  }
}
