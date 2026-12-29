"use client"

import * as React from "react"

import { Label } from "@/components/ui/label"
import { PasswordInput } from "@/components/ui/password-input"
import { reauthenticate } from "@/lib/api-keys"
import { needsReauth } from "@/lib/connect-api"

/** Runs an action that may ask for the password once more (join tokens, revoking, the console, approving a server). */
export function useStepUp() {
  const [ask, setAsk] = React.useState(false)
  const [password, setPassword] = React.useState("")
  const guarded = async <T,>(work: () => Promise<T>): Promise<T> => {
    if (ask) {
      const result = await reauthenticate(password)
      if (!result.ok) throw new Error(result.error)
    }
    try {
      const value = await work()
      setAsk(false)
      setPassword("")
      return value
    } catch (e) {
      if (needsReauth(e)) {
        setAsk(true)
        throw new Error("Confirm your password, then try again.")
      }
      throw e
    }
  }
  const field = ask ? (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="step-up-password">Your password</Label>
      <PasswordInput
        id="step-up-password"
        value={password}
        autoFocus
        autoComplete="current-password"
        onChange={(event) => setPassword(event.target.value)}
      />
    </div>
  ) : null
  return { guarded, field }
}
