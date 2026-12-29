"use client"

import * as React from "react"
import { TerminalIcon } from "lucide-react"
import type { AddressCheck, SetupState } from "@ucch/protocol"
import { parseServerAddress } from "@ucch/protocol/plain"

import { AddressCheckResult, AddressNeeds, addressWorks } from "@/components/address-check"
import { SetupSkeleton } from "@/components/page-skeletons"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { PasswordInput } from "@/components/ui/password-input"
import { checkSetupAddress, fetchSetup, finishSetup } from "@/lib/server-address-api"

/** A new server's first setup: the code from its log, its domain, and the admin's account. */
export function SetupForm() {
  const [state, setState] = React.useState<SetupState | null>(null)
  const [origin, setOrigin] = React.useState("")
  const [check, setCheck] = React.useState<AddressCheck | null>(null)
  const [busy, setBusy] = React.useState<"checking" | "saving" | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [done, setDone] = React.useState<{ origin: string; works: boolean } | null>(null)

  const load = React.useCallback(() => {
    setError(null)
    fetchSetup().then(
      (next) => {
        if (!next.required) window.location.replace("/login")
        else setState(next)
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    )
  }, [])
  React.useEffect(() => {
    setOrigin(window.location.origin)
    load()
  }, [load])

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const code = String(form.get("code"))
    setError(null)
    try {
      let result = check
      if (!result) {
        const parsed = parseServerAddress(origin)
        if (!parsed.ok) throw new Error(parsed.error)
        setBusy("checking")
        result = await checkSetupAddress(code, origin)
        setCheck(result)
        // Shown first; pressing again saves it anyway.
        if (!addressWorks(result)) return
      }
      setBusy("saving")
      const saved = await finishSetup({
        code,
        origin,
        ...(state?.needsAccount ? { email: String(form.get("email")), password: String(form.get("password")) } : {}),
      })
      setDone({ origin: saved.origin, works: result.app === "ok" })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  if (done) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="text-xl font-bold">UCCH is set up</h1>
        <p className="text-sm">
          {done.works ? "Sign in at your new address:" : "Once its DNS records and certificate are ready, sign in at:"}{" "}
          <span className="font-mono break-all">{done.origin}</span>
        </p>
        {!done.works && (
          <p className="text-muted-foreground text-sm">
            If the address turns out to be wrong, set <code>ROOT_DOMAIN</code> in the server’s environment and restart it.
          </p>
        )}
        <Button nativeButton={false} render={<a href={`${done.origin}/login`} />}>
          Go to sign in
        </Button>
      </div>
    )
  }
  if (!state) {
    if (!error) return <SetupSkeleton />
    return (
      <div className="flex flex-col gap-4">
        <p role="alert" className="text-destructive text-sm">{error}</p>
        <Button variant="outline" onClick={load}>Try again</Button>
      </div>
    )
  }

  const saveAnyway = check !== null && !addressWorks(check)
  return (
    <form onSubmit={(event) => void onSubmit(event)}>
      <FieldGroup>
        <div className="flex flex-col gap-3">
          <div className="flex size-9 items-center justify-center rounded-md border">
            <TerminalIcon className="size-5" aria-hidden="true" />
          </div>
          <h1 className="text-xl font-bold">Set up your UCCH server</h1>
        </div>

        <Field>
          <FieldLabel htmlFor="code">Setup code</FieldLabel>
          <Input id="code" name="code" required autoComplete="off" autoCapitalize="characters" spellCheck={false} placeholder="ABCD-EFGH-JKMN" className="font-mono" disabled={busy !== null} />
          <FieldDescription>Find it at the end of the server’s log. It changes when the server restarts.</FieldDescription>
        </Field>

        <Field>
          <FieldLabel htmlFor="origin">Domain</FieldLabel>
          <Input
            id="origin"
            name="origin"
            required
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="ucch.example.com"
            className="font-mono"
            value={origin}
            disabled={busy !== null}
            onChange={(event) => {
              setOrigin(event.target.value)
              setCheck(null)
            }}
          />
          <FieldDescription>Your own domain or subdomain. You can change it later in Admin settings.</FieldDescription>
          <AddressNeeds value={origin} />
        </Field>

        {state.needsAccount && (
          <>
            <Field>
              <FieldLabel htmlFor="email">Admin email</FieldLabel>
              <Input id="email" name="email" type="email" required maxLength={320} autoComplete="username" disabled={busy !== null} />
            </Field>
            <Field>
              <FieldLabel htmlFor="password">Password</FieldLabel>
              <PasswordInput id="password" name="password" required minLength={8} maxLength={200} autoComplete="new-password" disabled={busy !== null} />
              <FieldDescription>At least 8 characters.</FieldDescription>
            </Field>
          </>
        )}

        {check && <AddressCheckResult check={check} />}
        {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
        <Button type="submit" disabled={busy !== null}>
          {busy === "checking" ? "Checking the domain…" : busy === "saving" ? "Saving…" : saveAnyway ? "Save anyway" : "Finish setup"}
        </Button>
        {saveAnyway && (
          <Button type="button" variant="outline" disabled={busy !== null} onClick={(event) => {
            setCheck(null)
            // After the state is cleared, so the submit checks again.
            const form = event.currentTarget.form
            setTimeout(() => form?.requestSubmit())
          }}>
            Check again
          </Button>
        )}
      </FieldGroup>
    </form>
  )
}
