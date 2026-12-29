"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { GlobeIcon, Loader2Icon } from "lucide-react"
import type { AddressCheck } from "@ucch/protocol"
import { parseServerAddress } from "@ucch/protocol/plain"

import { AddressCheckResult, AddressNeeds, addressWorks } from "@/components/address-check"
import { SettingsSection } from "@/components/layout/settings-section"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { qk } from "@/lib/query-keys"
import { checkServerAddress, fetchServerAddress, saveServerAddress } from "@/lib/server-address-api"

/** Settings → Admin → Integrations: the domain people open this server at. */
export function ServerAddressSettings() {
  const inputId = React.useId()
  const queryClient = useQueryClient()
  const query = useQuery({ queryKey: qk.serverAddress, queryFn: fetchServerAddress })
  const view = query.data
  const [draft, setDraft] = React.useState<string | null>(null)
  const [check, setCheck] = React.useState<AddressCheck | null>(null)
  const [busy, setBusy] = React.useState<"checking" | "saving" | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [saved, setSaved] = React.useState<string | null>(null)

  const value = draft ?? view?.origin ?? ""
  const parsed = parseServerAddress(value)
  const changed = parsed.ok ? parsed.address.origin !== view?.origin : draft !== null

  async function run(kind: "checking" | "saving", work: () => Promise<void>) {
    setBusy(kind)
    setError(null)
    try {
      await work()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }
  const runCheck = () => run("checking", async () => setCheck(await checkServerAddress(value)))

  async function save() {
    // Checked first; pressing again saves it anyway.
    if (!check) {
      let works = false
      await run("checking", async () => {
        const result = await checkServerAddress(value)
        setCheck(result)
        works = addressWorks(result)
      })
      if (!works) return
    }
    await run("saving", async () => {
      const next = await saveServerAddress(value)
      queryClient.setQueryData(qk.serverAddress, next)
      setDraft(null)
      setCheck(null)
      setSaved(next.origin)
    })
  }

  return (
    <SettingsSection
      icon={GlobeIcon}
      title="Server address"
      description="The domain people open this server at. Links, sign-in and live previews use it."
      bare
    >
      {!view ? (
        query.isError ? (
          <p role="alert" className="text-danger text-sm">
            {query.error instanceof Error ? query.error.message : "Could not load the address."}
          </p>
        ) : (
          <Skeleton className="h-9 w-full rounded-md" />
        )
      ) : (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <label htmlFor={inputId} className="text-sm font-medium">
            Domain
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id={inputId}
              inputMode="url"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="ucch.example.com"
              value={value}
              readOnly={!view.canEdit}
              disabled={busy !== null}
              onChange={(event) => {
                setDraft(event.target.value)
                setCheck(null)
                setSaved(null)
              }}
              className="min-w-0 flex-1 font-mono text-xs"
            />
            <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void runCheck()}>
              {busy === "checking" && <Loader2Icon className="animate-spin" />}
              Check
            </Button>
            {view.canEdit && (
              <Button type="submit" size="sm" disabled={busy !== null || !changed}>
                {busy === "saving" && <Loader2Icon className="animate-spin" />}
                {check && !addressWorks(check) ? "Save anyway" : "Save"}
              </Button>
            )}
          </div>
          {!view.canEdit && (
            <p className="text-muted-foreground text-xs">
              Set by the server’s environment. To change it, edit <code>ROOT_DOMAIN</code> or <code>PUBLIC_WEB_ORIGIN</code> there and restart.
            </p>
          )}
          {view.canEdit && changed && (
            <>
              <AddressNeeds value={value} />
              <p className="text-muted-foreground text-xs">
                Everyone signs in again at the new address. Also update it in your GitHub OAuth app, Collabora, worker servers and UCCH desktop apps.
              </p>
            </>
          )}
          {check && <AddressCheckResult check={check} />}
          {saved && (
            <p role="status" className="text-sm">
              Saved. <a className="underline underline-offset-2" href={saved}>Open {saved}</a>. This address keeps working until the server restarts.
            </p>
          )}
          {error && (
            <p role="alert" className="text-danger text-xs">
              {error}
            </p>
          )}
        </form>
      )}
    </SettingsSection>
  )
}
