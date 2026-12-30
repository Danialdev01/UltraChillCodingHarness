"use client"

import * as React from "react"
import { CheckCheckIcon, CheckIcon, KeyRoundIcon, Loader2Icon, TriangleAlertIcon, XIcon } from "lucide-react"
import { PROJECT_KEY_MAX, splitEnvRefs, type EnvUseRequest } from "@ucch/protocol/plain"

import { EnvRefChip } from "@/components/env/env-ref"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { approveEnvUse, denyEnvUse, isWrongKey } from "@/lib/env-api"
import { lockProject, takeKey, unlockProject, useProjectUnlocked } from "@/lib/project-key-store"
import { useToast } from "@/lib/realtime"

/**
 * An agent asking to use environment variables: which ones, and the website
 * or the whole command they would go to. Answered over HTTP rather than as
 * a chat command, because a yes carries the project key.
 *
 * It outlives the turn that asked, so a question from hours ago is still
 * here to answer. Nothing is focused on Allow: a key must not go out
 * because Enter was pressed for something else.
 */
export function EnvPermissionCard({ request, projectHash, onAnswered }: { request: EnvUseRequest; projectHash: string; onAnswered: () => void }) {
  const unlocked = useProjectUnlocked(projectHash)
  const toast = useToast()
  const [key, setKey] = React.useState("")
  const [busy, setBusy] = React.useState<"once" | "session" | "deny" | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const keyId = React.useId()
  const { spec } = request
  const names = request.variables.map((v) => v.name)
  const short = request.variables.filter((v) => v.short).map((v) => v.name)

  async function answer(choice: "once" | "session" | "deny") {
    if (busy) return
    setError(null)
    if (choice !== "deny" && !unlocked && !key) return setError("Enter the project key to allow this.")
    setBusy(choice)
    try {
      if (choice === "deny") await denyEnvUse(projectHash, request.id)
      else {
        const projectKey = key || takeKey(projectHash)
        if (!projectKey) throw new Error("Enter the project key to allow this.")
        const { warning } = await approveEnvUse(projectHash, request.id, projectKey, choice)
        if (key) unlockProject(projectHash, key)
        setKey("")
        if (warning) {
          // Not on the card: once answered, it goes.
          toast({ title: "Allowed, but the AI could not be told", description: `${warning} Send it a message to continue.`, tone: "error" })
        }
      }
      onAnswered()
    } catch (e) {
      if (isWrongKey(e)) lockProject(projectHash)
      setError(e instanceof Error ? e.message : String(e))
      setBusy(null)
    }
  }

  return (
    <div
      role="alertdialog"
      aria-label={`Use of ${names.join(", ")} needs your approval`}
      data-testid="env-permission"
      className="border-ucch-active/50 composer-glass flex flex-col gap-2 rounded-lg border px-3 py-2.5 text-xs"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
        <KeyRoundIcon className="text-ucch-active size-3.5 shrink-0" />
        <span className="font-medium">The AI wants to use</span>
        {names.map((name) => (
          <EnvRefChip key={name} name={name} />
        ))}
        <span className="font-medium">{request.host ? "to send a request to" : "in a command"}</span>
        {request.host && <strong className="font-mono text-sm break-all">{request.host}</strong>}
      </div>

      <div className="bg-muted/50 max-h-60 overflow-auto rounded p-2 font-mono whitespace-pre-wrap wrap-anywhere">
        {spec.kind === "run" ? (
          <>
            {spec.command}
            <p className="text-muted-foreground mt-2">
              {spec.cwd ? `in ${spec.cwd} · ` : ""}
              {spec.variables.map((v) => (v.as === v.name ? `$${v.as}` : `$${v.as} = ${v.name}`)).join(", ")}
            </p>
          </>
        ) : (
          <>
            <p>
              <span className="font-semibold">{spec.method}</span> <Refs text={spec.url} />
            </p>
            {spec.headers.map((header, i) => (
              <p key={i}>
                {header.name}: <Refs text={header.value} />
              </p>
            ))}
            {spec.basicAuth && (
              <p>
                login: <Refs text={`${spec.basicAuth.username} / ${spec.basicAuth.password}`} />
              </p>
            )}
            {spec.body && (
              <p className="mt-2">
                <Refs text={spec.body} />
              </p>
            )}
            {spec.saveTo && <p className="text-muted-foreground mt-2">saves the response to {spec.saveTo}</p>}
          </>
        )}
      </div>

      {(spec.kind === "run" || short.length > 0) && (
        <div className="text-muted-foreground flex gap-1.5">
          <TriangleAlertIcon className="mt-px size-3.5 shrink-0" />
          <div className="flex flex-col gap-1">
            {spec.kind === "run" && <p>This command can read the value. Allowing it for the session also covers later changes to scripts it runs.</p>}
            {short.length > 0 && <p>{short.join(", ")} is too short to hide in results, so the AI will not see the output.</p>}
          </div>
        </div>
      )}

      <form
        className="flex flex-col gap-2 @md:flex-row @md:items-end"
        onSubmit={(event) => {
          event.preventDefault()
          void answer("once")
        }}
      >
        {!unlocked ? (
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <label htmlFor={keyId} className="text-muted-foreground">
              Project key
            </label>
            <Input
              id={keyId}
              type="password"
              value={key}
              onChange={(event) => setKey(event.target.value)}
              maxLength={PROJECT_KEY_MAX}
              autoComplete="off"
              data-1p-ignore=""
              data-lpignore="true"
              disabled={busy !== null}
              className="h-7 text-xs"
            />
          </div>
        ) : (
          <div className="flex-1" />
        )}
        <div className="flex shrink-0 flex-wrap justify-end gap-1.5">
          <Button type="button" size="sm" variant="outline" className="h-7 gap-1 text-xs" onClick={() => void answer("deny")} disabled={busy !== null}>
            {busy === "deny" ? <Loader2Icon className="animate-spin" /> : <XIcon />}
            Deny
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1 text-xs"
            onClick={() => void answer("session")}
            disabled={busy !== null}
            title={
              request.host
                ? `Allow any request to ${request.host} with ${names.join(", ")} in this session, for up to 12 hours`
                : "Allow this exact command in this session, for up to 12 hours"
            }
          >
            {busy === "session" ? <Loader2Icon className="animate-spin" /> : <CheckCheckIcon />}
            Allow for this session
          </Button>
          <Button type="submit" size="sm" className="h-7 gap-1 text-xs" disabled={busy !== null}>
            {busy === "once" ? <Loader2Icon className="animate-spin" /> : <CheckIcon />}
            Allow once
          </Button>
        </div>
      </form>

      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

function Refs({ text }: { text: string }) {
  return (
    <>
      {splitEnvRefs(text).map((part, i) => ("name" in part ? <EnvRefChip key={i} name={part.name} /> : <React.Fragment key={i}>{part.text}</React.Fragment>))}
    </>
  )
}
