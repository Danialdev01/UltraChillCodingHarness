"use client"

import * as React from "react"
import { DownloadIcon, FileIcon, Loader2Icon, SaveIcon } from "lucide-react"
import { previewKindFor } from "@ucch/protocol/plain"

import { EmailGate } from "@/components/email-gate"
import { FileTypeIcon } from "@/components/file-type-icon"
import { CodeLinesSkeleton, ListRowsSkeleton } from "@/components/page-skeletons"
import { Button, buttonVariants } from "@/components/ui/button"
import {
  ShareSignInRequired,
  identifyForShare,
  openShare,
  readSharedFile,
  saveSharedFile,
  sharedRawUrl,
  signInToShare,
  type SharedView,
} from "@/lib/shares-api"
import { cn } from "@/lib/utils"

type State =
  | { kind: "loading" }
  | { kind: "open"; view: SharedView }
  | { kind: "sign-in"; projectName: string; message: string }
  | { kind: "gone"; message: string }

/**
 * What someone opening a share link sees, at `/s/{token}`: the files it
 * names down the side, the one picked on the right -- a picture or PDF
 * shown, text shown or, with edit access, edited and saved -- and a download
 * for each. A link for named people asks for an address and a password first.
 */
export function SharedFilesPage({ token }: { token: string }) {
  const [state, setState] = React.useState<State>({ kind: "loading" })

  const load = React.useCallback(async () => {
    try {
      setState({ kind: "open", view: await openShare(token) })
    } catch (error) {
      if (error instanceof ShareSignInRequired) {
        setState({ kind: "sign-in", projectName: error.projectName, message: error.message })
      } else {
        setState({ kind: "gone", message: error instanceof Error ? error.message : String(error) })
      }
    }
  }, [token])

  React.useEffect(() => {
    void load()
  }, [load])

  if (state.kind === "loading") return <SharedFilesSkeleton />
  if (state.kind === "gone") {
    return (
      <Centered>
        <FileIcon className="text-muted-foreground size-6" />
        <p className="text-sm">{state.message}</p>
      </Centered>
    )
  }
  if (state.kind === "sign-in") {
    return (
      <Centered>
        <EmailGate
          title={state.projectName ? `Files from ${state.projectName}` : "Shared files"}
          description="These files were shared with an email address. Enter yours to open them."
          identify={(email) => identifyForShare(token, email)}
          signIn={async (email, password) => {
            await signInToShare(token, email, password)
          }}
          onSignedIn={() => {
            setState({ kind: "loading" })
            void load()
          }}
        />
      </Centered>
    )
  }
  return <Viewer token={token} view={state.view} />
}

function Viewer({ token, view }: { token: string; view: SharedView }) {
  const [active, setActive] = React.useState(view.paths[0]!)

  return (
    <div className="bg-background flex h-svh flex-col">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b px-4">
        <span className="truncate text-sm font-medium">{view.projectName}</span>
        <span className="text-muted-foreground text-xs">
          {view.paths.length === 1 ? "1 shared file" : `${view.paths.length} shared files`} ·{" "}
          {view.access === "edit" ? "you can edit" : "view only"}
        </span>
        {view.signedInAs && (
          <span className="text-muted-foreground ml-auto truncate text-xs">Signed in as {view.signedInAs}</span>
        )}
      </header>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        {view.paths.length > 1 && (
          <nav className="max-h-48 shrink-0 overflow-y-auto border-b p-2 md:max-h-none md:w-64 md:border-r md:border-b-0">
            <ul className="flex flex-col gap-0.5">
              {view.paths.map((path) => (
                <li key={path}>
                  <button
                    type="button"
                    onClick={() => setActive(path)}
                    aria-current={path === active ? "true" : undefined}
                    className={cn(
                      "hover:bg-accent flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px]",
                      path === active && "bg-accent font-medium",
                    )}
                    title={path}
                  >
                    <FileTypeIcon name={path} className="size-4 shrink-0" />
                    <span className="truncate">{path}</span>
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        )}
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">
          <FilePane key={active} token={token} path={active} canEdit={view.access === "edit"} />
        </main>
      </div>
    </div>
  )
}

function FilePane({ token, path, canEdit }: { token: string; path: string; canEdit: boolean }) {
  const preview = previewKindFor(path)
  const download = sharedRawUrl(token, path, true)
  const name = path.slice(path.lastIndexOf("/") + 1)

  return (
    <>
      <div className="flex h-11 shrink-0 items-center gap-2 border-b px-4">
        <FileTypeIcon name={path} className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate font-mono text-xs" title={path}>
          {path}
        </span>
        <a href={download} download={name} className={buttonVariants({ variant: "outline", size: "sm" })}>
          <DownloadIcon />
          Download
        </a>
      </div>
      {preview === "image" ? (
        <div className="grid min-h-0 flex-1 place-items-center overflow-auto p-4">
          {/* eslint-disable-next-line @next/next/no-img-element -- a same-origin API stream, not a static asset */}
          <img src={sharedRawUrl(token, path)} alt={name} className="max-h-full max-w-full object-contain" />
        </div>
      ) : preview === "pdf" ? (
        <iframe src={sharedRawUrl(token, path)} title={name} className="min-h-0 w-full flex-1 border-0" />
      ) : preview === "video" ? (
        <div className="grid min-h-0 flex-1 place-items-center p-4">
          <video src={sharedRawUrl(token, path)} controls className="max-h-full max-w-full" />
        </div>
      ) : (
        <TextPane token={token} path={path} canEdit={canEdit} />
      )}
    </>
  )
}

function TextPane({ token, path, canEdit }: { token: string; path: string; canEdit: boolean }) {
  const [file, setFile] = React.useState<{ content: string; version: string } | null>(null)
  const [draft, setDraft] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [savedAt, setSavedAt] = React.useState<Date | null>(null)

  React.useEffect(() => {
    let live = true
    readSharedFile(token, path).then(
      (loaded) => {
        if (!live) return
        setFile(loaded)
        setDraft(loaded.content)
      },
      (err) => live && setError(err instanceof Error ? err.message : String(err)),
    )
    return () => {
      live = false
    }
  }, [token, path])

  const dirty = file !== null && draft !== file.content

  async function save() {
    if (!file || !dirty || saving) return
    setSaving(true)
    setError(null)
    try {
      const { version } = await saveSharedFile(token, path, draft, file.version)
      setFile({ content: draft, version })
      setSavedAt(new Date())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  if (error && !file) {
    return (
      <Centered>
        <p className="text-muted-foreground text-sm">
          {error === "this file is not text" ? "This file cannot be shown here. Download it to open it." : error}
        </p>
      </Centered>
    )
  }
  if (!file) {
    return (
      <div className="p-4">
        <CodeLinesSkeleton />
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <textarea
        value={draft}
        readOnly={!canEdit}
        spellCheck={false}
        aria-label={path}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "s" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault()
            void save()
          }
        }}
        className="min-h-0 flex-1 resize-none bg-transparent p-4 font-mono text-[13px] leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      />
      {canEdit && (
        <div className="flex h-12 shrink-0 items-center gap-3 border-t px-4">
          <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
            {error ? (
              <span className="text-destructive">{error}</span>
            ) : dirty ? (
              "Unsaved changes"
            ) : savedAt ? (
              `Saved at ${savedAt.toLocaleTimeString()}`
            ) : (
              "Edits are saved into the project."
            )}
          </span>
          <Button size="sm" disabled={!dirty || saving} onClick={() => void save()}>
            {saving ? <Loader2Icon className="animate-spin" /> : <SaveIcon />}
            Save
          </Button>
        </div>
      )}
    </div>
  )
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="bg-background flex min-h-svh flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      {children}
    </div>
  )
}

/** The page's shape while the link is looked up: the header, a file list, the file. */
export function SharedFilesSkeleton() {
  return (
    <div className="bg-background flex h-svh flex-col" aria-busy="true">
      <div className="h-12 shrink-0 border-b" />
      <div className="flex min-h-0 flex-1">
        <div className="hidden w-64 shrink-0 border-r p-2 md:block">
          <ListRowsSkeleton rows={4} className="flex flex-col gap-2" />
        </div>
        <div className="flex-1 p-4">
          <CodeLinesSkeleton />
        </div>
      </div>
    </div>
  )
}
