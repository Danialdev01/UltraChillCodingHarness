"use client"

import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { registerWithLink } from "@/lib/admin-users-api"

export default function RegisterPage() {
  const [token, setToken] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    setToken(window.location.hash.slice(1))
  }, [])

  return (
    <main className="mx-auto flex min-h-svh w-full max-w-sm flex-col justify-center gap-4 p-6">
      <h1 className="text-xl font-bold">Create your UCCH account</h1>
      {token === "" && <p role="alert" className="text-destructive text-sm">Open the registration link you received.</p>}
      {token && (
        <form className="grid gap-4" onSubmit={async (event) => {
          event.preventDefault()
          const form = new FormData(event.currentTarget)
          setBusy(true)
          setError("")
          try {
            await registerWithLink(token, String(form.get("username")), String(form.get("password")))
            window.location.replace("/login")
          } catch (error) {
            setError(error instanceof Error ? error.message : "Could not create your account.")
            setBusy(false)
          }
        }}>
          <label className="grid gap-2 text-sm font-medium">
            Username
            <Input name="username" autoComplete="username" autoCapitalize="none" spellCheck={false}
              required minLength={3} maxLength={64} disabled={busy} />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            Password
            <Input name="password" type="password" autoComplete="new-password" required minLength={8} maxLength={200} disabled={busy} />
          </label>
          {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
          <Button type="submit" disabled={busy}>{busy ? "Creating account…" : "Create account"}</Button>
        </form>
      )}
    </main>
  )
}
