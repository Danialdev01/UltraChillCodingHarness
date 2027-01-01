"use client"

import * as React from "react"
import { ExternalLinkIcon, Loader2Icon, LogOutIcon } from "lucide-react"

import { AntigravityQuotaPanel, useAntigravityQuota } from "@/components/antigravity-quota"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  antigravityBlocker,
  cancelAntigravityLogin,
  signOutAccount,
  startAntigravityLogin,
  submitAntigravityCode,
  type AgentAccount,
  type AntigravityLoginAttempt,
  type ProviderCard,
} from "@/lib/providers-api"

/**
 * Settings → AI providers → Antigravity: what the pilot's state needs. The
 * operator's configuration when the executable is missing or too old; a
 * Google sign-in when signed out; and, signed in, the account and its quota.
 */
export function AntigravityRows({
  card,
  account,
  onChanged,
}: {
  card: ProviderCard | null
  account: AgentAccount | null
  onChanged: () => void
}) {
  const quota = useAntigravityQuota(Boolean(card?.enabled))
  if (!card) return <p className="text-muted-foreground px-4 py-3 text-sm">Checking Antigravity…</p>
  const blocker = antigravityBlocker(card)
  const availability = card.availability ?? (card.authenticated ? "ready" : "signed_out")

  return (
    <div className="flex flex-col gap-5 px-4 py-4">
      <p className="text-muted-foreground text-sm leading-relaxed">
        A pilot: Google&apos;s own Antigravity CLI, unmodified, on your personal Google account. Your sign-in stays with the
        CLI on this server; UCCH never reads it.{" "}
        <a href="https://antigravity.google/terms/" target="_blank" rel="noreferrer" className="underline underline-offset-2">
          Google&apos;s terms
        </a>
        {card.version ? ` · Version ${card.version}` : ""}
      </p>

      {availability === "not_configured" && (
        <div className="border-warning/40 bg-warning-soft text-warning rounded-[10px] border px-4 py-3 text-sm">
          <p className="font-medium">Antigravity is not set up on this server</p>
          {card.error && <p className="mt-1 opacity-90">{card.error}</p>}
          <ol className="mt-2 list-decimal space-y-1 pl-5 opacity-90">
            <li>
              Set <code className="font-mono">ANTIGRAVITY_PILOT_USER_ID</code> to your user id. The image already installs
              Google&apos;s <code className="font-mono">agy</code> CLI; set{" "}
              <code className="font-mono">ANTIGRAVITY_BIN</code> only to use another copy.
            </li>
            <li>Restart UCCH, then sign in with Google here.</li>
          </ol>
          <p className="mt-2 text-xs opacity-80">Only server admins see this until it is set up.</p>
        </div>
      )}

      {(availability === "missing_binary" || availability === "incompatible" || availability === "unavailable_node") && (
        <div className="border-warning/40 bg-warning-soft text-warning rounded-[10px] border px-4 py-3 text-sm">
          <p className="font-medium">{blocker}</p>
          {card.error && <p className="mt-1 opacity-90">{card.error}</p>}
          <p className="mt-2 opacity-90">
            A server admin can install the latest <code className="font-mono">agy</code> with Update harnesses at the top
            of this page, or point <code className="font-mono">ANTIGRAVITY_BIN</code> at another copy and restart UCCH.
          </p>
        </div>
      )}

      {availability === "signed_out" && account && <AntigravitySignIn profileId={account.id} onSignedIn={onChanged} />}

      {availability === "ready" && account && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm">
            Signed in{card.account ? ` as ${card.account}` : ""} · Personal
          </p>
          <Button
            variant="outline"
            className="h-8 gap-1.5 text-xs"
            onClick={() => {
              if (!window.confirm("Sign out of Antigravity? Its running turns stop; your sessions' history stays.")) return
              void signOutAccount(account.id).then(onChanged, onChanged)
            }}
          >
            <LogOutIcon className="size-3.5" aria-hidden /> Sign out
          </Button>
        </div>
      )}

      {card.warnings?.map((warning) => (
        <p key={warning} className="text-muted-foreground text-xs">
          {warning}
        </p>
      ))}

      <AntigravityQuotaPanel state={quota} className="border-t pt-4" />
    </div>
  )
}

/**
 * The CLI's remote sign-in: its Google link to open, and a box for the code
 * Google shows afterwards. The link and the code live in this component's
 * state for the attempt alone, and the code is cleared once sent.
 */
function AntigravitySignIn({ profileId, onSignedIn }: { profileId: string; onSignedIn: () => void }) {
  const [attempt, setAttempt] = React.useState<AntigravityLoginAttempt | null>(null)
  const [code, setCode] = React.useState("")
  const [busy, setBusy] = React.useState<"start" | "code" | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const codeId = React.useId()

  // Leaving the page ends the attempt: nothing is left waiting on the server.
  const live = React.useRef<AntigravityLoginAttempt | null>(null)
  live.current = attempt
  React.useEffect(
    () => () => {
      if (live.current) void cancelAntigravityLogin(profileId, live.current.attemptId).catch(() => {})
    },
    [profileId],
  )

  async function start() {
    setBusy("start")
    setError(null)
    try {
      setAttempt(await startAntigravityLogin(profileId))
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start signing in.")
    } finally {
      setBusy(null)
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!attempt || !code.trim()) return
    setBusy("code")
    setError(null)
    const sent = code
    setCode("")
    try {
      await submitAntigravityCode(profileId, attempt.attemptId, sent)
      setAttempt(null)
      onSignedIn()
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not sign in.")
    } finally {
      setBusy(null)
    }
  }

  function cancel() {
    if (attempt) void cancelAntigravityLogin(profileId, attempt.attemptId).catch(() => {})
    setAttempt(null)
    setCode("")
    setError(null)
  }

  if (!attempt) {
    return (
      <div className="flex flex-col gap-2">
        <div>
          <Button className="h-8 text-xs" onClick={() => void start()} disabled={busy !== null}>
            {busy === "start" ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden /> : null}
            Sign in with Google
          </Button>
        </div>
        {error && (
          <p role="alert" className="text-destructive text-xs">
            {error}
          </p>
        )}
      </div>
    )
  }

  return (
    <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-3">
      <ol className="text-muted-foreground list-decimal space-y-1 pl-5 text-sm">
        <li>
          <a href={attempt.url} target="_blank" rel="noreferrer noopener" className="text-foreground inline-flex items-center gap-1 underline underline-offset-2">
            Open Google sign-in <ExternalLinkIcon className="size-3" aria-hidden />
          </a>{" "}
          and sign in with your personal Google account.
        </li>
        <li>Paste the code Google shows you here.</li>
      </ol>
      <div className="flex flex-col gap-2 sm:flex-row">
        <label htmlFor={codeId} className="sr-only">
          Sign-in code
        </label>
        <Input
          id={codeId}
          value={code}
          onChange={(event) => setCode(event.target.value)}
          placeholder="Sign-in code"
          autoComplete="off"
          spellCheck={false}
          className="h-9 font-mono text-sm"
          disabled={busy !== null}
        />
        <div className="flex gap-2">
          <Button type="submit" className="h-9" disabled={busy !== null || !code.trim()}>
            {busy === "code" ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden /> : null}
            Finish
          </Button>
          <Button type="button" variant="ghost" className="h-9" onClick={cancel} disabled={busy === "code"}>
            Cancel
          </Button>
        </div>
      </div>
      <p className="text-muted-foreground text-xs">
        This link expires at {new Date(attempt.expiresAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.
      </p>
      {error && (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
    </form>
  )
}
