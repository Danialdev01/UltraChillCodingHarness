"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { FileTextIcon, Loader2Icon, WorkflowIcon, type LucideIcon } from "lucide-react"

import { SettingsSection } from "@/components/layout/settings-section"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { qk } from "@/lib/query-keys"
import { fetchServerIntegrations, setServerIntegrations } from "@/lib/workspace-api"
import type { ServerIntegrationSettings } from "@ucch/protocol"

/**
 * Settings → Admin → Integrations: outside services the whole application
 * uses -- the draw.io server `.drawio` files open in, and the Collabora
 * Online server Office documents and PDFs open in.
 */
export function IntegrationSettings() {
  const query = useQuery({ queryKey: qk.serverIntegrations, queryFn: fetchServerIntegrations })
  const view = query.data
  const readOnly = view && !view.canEdit ? " Only a server admin can change it." : ""
  return (
    <>
      <UrlIntegration
        field="drawioUrl"
        icon={WorkflowIcon}
        title="draw.io server"
        placeholder="https://drawio.example.com"
        description={
          <>
            A draw.io (diagrams.net) server, such as a self-hosted <code>jgraph/drawio</code> container. With one set, a{" "}
            <code>.drawio</code> file in the file view opens as a diagram you can edit, and saving writes the file back.
            Empty: those files open as XML.
            {readOnly}
          </>
        }
      />
      <UrlIntegration
        field="collaboraUrl"
        icon={FileTextIcon}
        title="Collabora Online"
        placeholder={view?.collabora?.fromEnv ?? "https://collabora.example.com"}
        description={
          <>
            A Collabora Online (CODE) server. With one set, Word, Excel, PowerPoint, OpenDocument and PDF files in the file
            view open in its editor, and it saves them back as you edit. Collabora fetches and saves the files through this
            server, so its <code>aliasgroup1</code> must allow this server&apos;s address.
            {view?.collabora?.fromEnv && (
              <>
                {" "}Empty: <code>COLLABORA_URL</code> from the server&apos;s environment is used.
              </>
            )}
            {!view?.collabora?.fromEnv && " Empty: the built-in Word and Excel editors."}
            {readOnly}
          </>
        }
      />
    </>
  )
}

/** One integration's server URL: shown, changed and cleared on its own. */
function UrlIntegration({
  field,
  icon,
  title,
  description,
  placeholder,
}: {
  field: keyof ServerIntegrationSettings
  icon: LucideIcon
  title: string
  description: React.ReactNode
  placeholder: string
}) {
  const inputId = React.useId()
  const queryClient = useQueryClient()
  const query = useQuery({ queryKey: qk.serverIntegrations, queryFn: fetchServerIntegrations })
  const view = query.data
  const [draft, setDraft] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const current = view?.settings[field] ?? ""
  const value = draft ?? current
  const editable = Boolean(view?.canEdit) && !saving

  async function save(next: string) {
    setSaving(true)
    setError(null)
    try {
      queryClient.setQueryData(qk.serverIntegrations, await setServerIntegrations({ [field]: next.trim() }))
      setDraft(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsSection icon={icon} title={title} description={description} bare>
      {!view ? (
        query.isError ? (
          <p role="alert" className="text-danger text-sm">
            {query.error instanceof Error ? query.error.message : "Could not load the integrations."}
          </p>
        ) : (
          <Skeleton className="h-9 w-full rounded-md" />
        )
      ) : (
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void save(value)
          }}
        >
          <label htmlFor={inputId} className="text-sm font-medium">
            Server URL
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id={inputId}
              type="url"
              inputMode="url"
              placeholder={placeholder}
              value={value}
              disabled={!editable}
              onChange={(e) => setDraft(e.target.value)}
              className="min-w-0 flex-1 font-mono text-xs"
            />
            <Button type="submit" size="sm" disabled={!editable || value.trim() === current}>
              {saving && <Loader2Icon className="animate-spin" />}
              Save
            </Button>
            {current && (
              <Button type="button" variant="ghost" size="sm" disabled={!editable} onClick={() => void save("")}>
                Clear
              </Button>
            )}
          </div>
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
