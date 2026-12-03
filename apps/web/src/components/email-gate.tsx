"use client"

import * as React from "react"
import { ArrowLeftIcon, MailIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import type { EmailStep } from "@/lib/workspace-api"

/**
 * Signing in on a link sent to one address: a share for named people, or an
 * invite to join a workspace.
 *
 * The address comes first, and the server says what follows: a password to
 * make (the address has no account yet), the one it already has, or -- for
 * an account that only signs in with GitHub -- the sign-in page.
 */
export function EmailGate({
  title,
  description,
  initialEmail,
  identify,
  signIn,
  onSignedIn,
}: {
  title: React.ReactNode
  description: React.ReactNode
  initialEmail?: string
  identify: (email: string) => Promise<{ next: EmailStep; minPassword: number }>
  signIn: (email: string, password: string) => Promise<void>
  onSignedIn: () => void
}) {
  const [email, setEmail] = React.useState(initialEmail ?? "")
  const [step, setStep] = React.useState<{ next: EmailStep; minPassword: number } | null>(null)
  const [password, setPassword] = React.useState("")
  const [confirm, setConfirm] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const creating = step?.next === "set-password"
  const tooShort = creating && password.length < step.minPassword
  const mismatch = creating && confirm !== "" && confirm !== password

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    setError(null)
    setBusy(true)
    try {
      if (!step) {
        setStep(await identify(email.trim()))
      } else if (step.next !== "github") {
        if (creating && (tooShort || confirm !== password)) return
        await signIn(email.trim(), password)
        onSignedIn()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} className="w-full max-w-sm">
      <FieldGroup>
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="flex size-9 items-center justify-center rounded-md border">
            <MailIcon className="size-5" />
          </div>
          <h1 className="text-xl font-bold">{title}</h1>
          <FieldDescription>{description}</FieldDescription>
        </div>

        <Field>
          <FieldLabel htmlFor="gate-email">Your email address</FieldLabel>
          <Input
            id="gate-email"
            type="email"
            autoComplete="email"
            placeholder="you@example.com"
            required
            value={email}
            readOnly={step !== null}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field>

        {step?.next === "github" && (
          <p className="text-sm">
            This address signs in with GitHub.{" "}
            <a className="underline underline-offset-2" href={`/login?next=${encodeURIComponent(location.pathname)}`}>
              Sign in
            </a>
            , then open this link again.
          </p>
        )}

        {step && step.next !== "github" && (
          <>
            <Field>
              <FieldLabel htmlFor="gate-password">{creating ? "Choose a password" : "Password"}</FieldLabel>
              <Input
                id="gate-password"
                type="password"
                autoComplete={creating ? "new-password" : "current-password"}
                autoFocus
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              {creating && (
                <FieldDescription>
                  First time here: this makes your account. At least {step.minPassword} characters.
                </FieldDescription>
              )}
            </Field>
            {creating && (
              <Field>
                <FieldLabel htmlFor="gate-confirm">Type it again</FieldLabel>
                <Input
                  id="gate-confirm"
                  type="password"
                  autoComplete="new-password"
                  required
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                />
                {mismatch && <FieldDescription className="text-destructive">The two do not match.</FieldDescription>}
              </Field>
            )}
          </>
        )}

        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}

        <Field>
          {step?.next !== "github" && (
            <Button type="submit" disabled={busy || (creating && (tooShort || confirm !== password))}>
              {busy ? "Working…" : !step ? "Continue" : creating ? "Create account and continue" : "Sign in"}
            </Button>
          )}
          {step && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setStep(null)
                setPassword("")
                setConfirm("")
                setError(null)
              }}
            >
              <ArrowLeftIcon />
              Use a different address
            </Button>
          )}
        </Field>
      </FieldGroup>
    </form>
  )
}
