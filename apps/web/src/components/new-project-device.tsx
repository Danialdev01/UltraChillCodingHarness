"use client"

import * as React from "react"
import { FolderIcon, FolderOpenIcon, LinkIcon, Loader2Icon, SearchIcon } from "lucide-react"

import { FIELD, FOCUS, Callout, HELPER, LABEL, OptionPanel, OptionTabs } from "@/components/form-dialog"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import type { GitRepo } from "@/lib/git-hosts-api"
import { shellError, useLocalProjects, type NewLocalProject, type ThisDevice } from "@/lib/native-client"
import { deriveProjectName, looksLikeRepoUrl } from "@/lib/repo-url"
import { settingsPageHref } from "@/lib/sections"
import { cn } from "@/lib/utils"
import { TransitionLink } from "@/lib/view-transitions"

export type DeviceSource = "folder" | "git" | "empty"

const DEVICE_SOURCES = [
  { value: "folder", title: "Existing folder", hint: "Use it as it is" },
  { value: "git", title: "Git", hint: "Clone a repo" },
  { value: "empty", title: "Empty", hint: "A new folder" },
] as const

/**
 * What the New project dialog holds for a project on this computer. Kept by
 * the dialog, so going to Cloud and back loses nothing. The folder is known
 * by a name and an id: its path stays with the app.
 */
export function useDeviceProject(open: boolean) {
  const bridge = useLocalProjects()
  const [source, setSource] = React.useState<DeviceSource>("folder")
  const [device, setDevice] = React.useState<ThisDevice | null>(null)
  const [folder, setFolder] = React.useState<{ id: string; name: string; git: boolean } | null>(null)
  const [choosing, setChoosing] = React.useState(false)
  const [chooseError, setChooseError] = React.useState<string | null>(null)
  const [gitMode, setGitMode] = React.useState<"list" | "url">("list")
  const [repo, setRepo] = React.useState<GitRepo | null>(null)
  const [url, setUrl] = React.useState("")
  /** For an empty project; the others take the name of their folder or repository. */
  const [typed, setTyped] = React.useState("")
  const [gitInit, setGitInit] = React.useState(true)
  const [sync, setSync] = React.useState(false)

  React.useEffect(() => {
    if (!open) {
      setSource("folder")
      setFolder(null)
      setChooseError(null)
      setGitMode("list")
      setRepo(null)
      setUrl("")
      setTyped("")
      setGitInit(true)
      setSync(false)
      return
    }
    let current = true
    bridge?.device().then((found) => current && setDevice(found), (error: unknown) => current && setChooseError(shellError(error)))
    return () => {
      current = false
    }
  }, [open, bridge])

  const cloneUrl = gitMode === "list" ? (repo?.cloneUrl ?? "") : url.trim()
  const name = source === "folder" ? (folder?.name ?? "") : source === "git" ? (gitMode === "list" ? (repo?.name ?? "") : deriveProjectName(url)) : typed
  const from: NewLocalProject["source"] | null =
    source === "folder"
      ? folder && { kind: "folder", folder: folder.id, gitInit: !folder.git && gitInit }
      : source === "git"
        ? looksLikeRepoUrl(cloneUrl) ? { kind: "git", url: cloneUrl } : null
        : { kind: "empty", gitInit }

  async function choose() {
    if (!bridge) return
    setChoosing(true)
    setChooseError(null)
    try {
      const picked = await bridge.chooseFolder()
      if (picked) setFolder(picked)
    } catch (error) {
      setChooseError(shellError(error))
    } finally {
      setChoosing(false)
    }
  }

  return {
    bridge, device, source, setSource, folder, choose, choosing, chooseError, gitMode, setGitMode, repo, setRepo, url, setUrl, name, setName: setTyped, gitInit, setGitInit, sync, setSync,
    /** What to send, or null while something is missing. */
    input: from && name.trim() && device && !device.problem ? { name: name.trim().slice(0, 100), sync, source: from } : null,
  }
}

export type DeviceProject = ReturnType<typeof useDeviceProject>

/** Where the project's files live. Only in UCCH Native; a browser has no computer to offer. */
export function ProjectLocation({ value, onChange, device, disabled }: { value: "cloud" | "device"; onChange: (value: "cloud" | "device") => void; device: ThisDevice | null; disabled: boolean }) {
  return (
    <OptionTabs
      value={value}
      onChange={onChange}
      label="Project location"
      options={[
        { value: "cloud", title: "Cloud", hint: "Runs on your server" },
        { value: "device", title: "This device", hint: device?.name ?? "Runs on this computer" },
      ]}
      disabled={disabled}
    >
      {null}
    </OptionTabs>
  )
}

/** The dialog's fields for a project on this computer, in place of the cloud's. */
export function DeviceProjectFields({ of, repoPicker, disabled }: { of: DeviceProject; repoPicker: React.ReactNode; disabled: boolean }) {
  const { device, source, folder } = of
  const offersGit = source === "empty" || (source === "folder" && folder !== null && !folder.git)
  return (
    <>
      {device?.problem && (
        <div role="alert" className="flex items-start justify-between gap-3 rounded-[8px] border border-dashed border-(--fd-border) px-3 py-2.5">
          <p className="min-w-0 text-[11.5px] leading-[1.55] text-(--fd-text-muted)">{device.problem}</p>
          <Button variant="outline" size="sm" nativeButton={false} render={<TransitionLink href={settingsPageHref("this-device")} />} className="shrink-0">
            This device
          </Button>
        </div>
      )}
      <OptionTabs value={source} onChange={of.setSource} label="Source code" aside="What should the project use?" options={DEVICE_SOURCES} disabled={disabled}>
        <OptionPanel value="folder">
          <div className="flex flex-col gap-1.5">
            <span id="new-project-folder-label" className={LABEL}>Folder</span>
            <button type="button" aria-labelledby="new-project-folder-label new-project-folder" disabled={disabled || of.choosing} onClick={() => void of.choose()} className={cn(FIELD, FOCUS)}>
              {of.choosing ? <Loader2Icon className="size-3.5 shrink-0 animate-spin" /> : folder ? <FolderIcon className="size-3.5 shrink-0" /> : <FolderOpenIcon className="size-3.5 shrink-0" />}
              <span id="new-project-folder" className={cn("min-w-0 grow truncate text-left", !folder && "text-(--fd-text-faint)")}>{folder?.name ?? "Choose a folder…"}</span>
              {folder && <span className="shrink-0 text-[11px] text-(--fd-text-muted)">Change</span>}
            </button>
            {of.chooseError ? (
              <p role="alert" className="text-destructive text-[11.5px]">{of.chooseError}</p>
            ) : (
              <p className={HELPER}>Sessions work directly in this folder. It stays where it is.</p>
            )}
          </div>
        </OptionPanel>
        <OptionPanel value="git">
          {of.gitMode === "list" ? (
            <div className="flex flex-col gap-1.5">
              <span id="new-project-device-repo-label" className={LABEL}>Repository</span>
              {repoPicker}
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="new-project-device-url" className={LABEL}>Git URL</label>
              <input
                id="new-project-device-url"
                value={of.url}
                onChange={(e) => of.setUrl(e.target.value)}
                placeholder="https://gitlab.example.com/team/repo.git"
                spellCheck={false}
                autoComplete="off"
                disabled={disabled}
                className={cn(FIELD, "fd-mono text-[11.5px] placeholder:text-(--fd-text-disabled)")}
              />
            </div>
          )}
          <p className={HELPER}>Cloned into your {device?.folder ?? "UCCH"} folder with this computer&apos;s Git sign-in.</p>
          <button
            type="button"
            disabled={disabled}
            onClick={() => of.setGitMode(of.gitMode === "list" ? "url" : "list")}
            className={cn("flex w-fit items-center gap-1.5 rounded-[4px] text-[11.5px] text-(--fd-text-muted) hover:text-(--fd-text) disabled:opacity-60", FOCUS)}
          >
            {of.gitMode === "list" ? <><LinkIcon className="size-3" />Use a Git URL</> : <><SearchIcon className="size-3" />Choose from your connected accounts</>}
          </button>
        </OptionPanel>
        <OptionPanel value="empty">
          <Callout icon={FolderIcon} accent className="p-3">A new folder named after the project is made in your {device?.folder ?? "UCCH"} folder on this computer.</Callout>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="new-project-device-name" className={LABEL}>Project name</label>
            <input
              id="new-project-device-name"
              value={of.name}
              onChange={(e) => of.setName(e.target.value)}
              placeholder="my-project"
              spellCheck={false}
              autoComplete="off"
              maxLength={100}
              disabled={disabled}
              className={cn(FIELD, "fd-mono placeholder:text-(--fd-text-disabled)")}
            />
          </div>
        </OptionPanel>
      </OptionTabs>

      <div role="separator" className="h-px bg-(--fd-border-subtle)" />

      <div className="flex flex-col divide-y divide-(--fd-border-subtle) rounded-[8px] border border-(--fd-border-subtle) bg-(--fd-field-muted)">
        {offersGit && (
          <Option id="new-project-git-init" label="Initialize Git" help="Needed for sessions on their own branch." checked={of.gitInit} onChange={of.setGitInit} disabled={disabled} />
        )}
        <Option
          id="new-project-sync"
          label="Enable cloud file sync"
          help="Keeps a copy of the files on your server too. Without it, the server keeps only the project's entry and its chats."
          checked={of.sync}
          onChange={of.setSync}
          disabled={disabled}
        />
      </div>
      <p className={HELPER}>UCCH asks you to allow work in this folder before it adds the project.</p>
    </>
  )
}

function Option({ id, label, help, checked, onChange, disabled }: { id: string; label: string; help: string; checked: boolean; onChange: (on: boolean) => void; disabled: boolean }) {
  return (
    <div className="flex items-center justify-between gap-4 px-3 py-2.5">
      <div className="min-w-0">
        <label htmlFor={id} className={LABEL}>{label}</label>
        <p id={`${id}-help`} className={cn(HELPER, "mt-0.5")}>{help}</p>
      </div>
      <Switch id={id} aria-describedby={`${id}-help`} checked={checked} onCheckedChange={onChange} disabled={disabled} />
    </div>
  )
}
