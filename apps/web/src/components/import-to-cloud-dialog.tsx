"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { CheckIcon, CircleAlertIcon, CloudUploadIcon, LaptopIcon, Loader2Icon, TriangleAlertIcon } from "lucide-react"
import { GIT_PROVIDER_LABELS, PROJECT_KEY_MAX } from "@ucch/protocol/plain"
import type { GitAccount, GitProvider } from "@ucch/protocol"

import {
  Callout,
  Code,
  FIELD,
  FormDialog,
  FormDialogFooter,
  FormField,
  HELPER,
  Optional,
  PopoverSelect,
  SECONDARY_BUTTON,
  Segmented,
} from "@/components/form-dialog"
import { HostChoice } from "@/components/git-host-choice"
import { PasswordInput } from "@/components/ui/password-input"
import { Skeleton } from "@/components/ui/skeleton"
import { GIT_PROVIDER_HREF } from "@/lib/git-accounts"
import { isValidRepoName, suggestRepoName, type GitOwner } from "@/lib/git-hosts-api"
import { desktopBridge, shellError, type ImportCheck, type ImportState, type ImportStep } from "@/lib/native-client"
import { newKeyProblem } from "@/lib/project-key"
import { cn } from "@/lib/utils"

const VISIBILITY = [
  { value: "private", label: "Private" },
  { value: "public", label: "Public" },
] as const

/** The steps as the person sees them, in order; the shell's finer ones fold into these. */
const STEPS: { label: string; steps: ImportStep[] }[] = [
  { label: "Create the repository", steps: ["repo"] },
  { label: "Commit the project's files", steps: ["commit"] },
  { label: "Upload the history", steps: ["upload"] },
  { label: "Push to the repository", steps: ["push", "remote"] },
  { label: "Clone it in the cloud", steps: ["clone", "key"] },
]

type Owner = GitOwner & { accountId: string; account: string }
const ownerKey = (owner: Owner) => `${owner.accountId}:${owner.login}`

const importer = () => desktopBridge()!.cloudImport!

/**
 * Copies a project of this computer to the cloud. The shell does the work and
 * keeps its progress, so closing and opening this again finds it as it was.
 */
export function ImportToCloudDialog({
  project,
  accounts,
  workspaces,
  open,
  onOpenChange,
}: {
  project: { hash: string; name: string }
  accounts: GitAccount[]
  workspaces: { id: string; name: string }[]
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const client = useQueryClient()
  const id = React.useId()
  const [host, setHost] = React.useState<GitProvider>(() => accounts.find((a) => a.connected)?.provider ?? "github")
  const [chosenOwner, setChosenOwner] = React.useState("")
  const [repo, setRepo] = React.useState(() => suggestRepoName(project.name))
  const [visibility, setVisibility] = React.useState<"private" | "public">("private")
  const [workspace, setWorkspace] = React.useState(workspaces[0]?.id ?? "")
  const [name, setName] = React.useState(project.name)
  const [key, setKey] = React.useState("")
  const [keyConfirm, setKeyConfirm] = React.useState("")
  /** The check these were ticked for: a changed project asks again. */
  const [replaceFor, setReplaceFor] = React.useState<string | null>(null)
  const [secretsFor, setSecretsFor] = React.useState<string | null>(null)
  const [startError, setStartError] = React.useState<string | null>(null)

  const local = { networkMode: "always", retry: false } as const
  const stateKey = ["cloud-import", project.hash]
  const state = useQuery({
    queryKey: stateKey,
    queryFn: () => importer().state(project.hash),
    ...local,
    staleTime: 0,
    refetchInterval: (query) => (query.state.data?.running ? 700 : false),
  })
  const job = state.data ?? null
  const check = useQuery({
    queryKey: ["cloud-import-check", project.hash],
    queryFn: () => importer().check(project.hash),
    ...local,
    staleTime: 0,
    gcTime: 0,
    enabled: !job?.running && job?.step !== "done",
    refetchOnWindowFocus: true,
  })
  const usable = accounts.filter((a) => a.provider === host && a.connected)
  const owners = useQuery({
    queryKey: ["cloud-import-owners", usable.map((a) => a.id)],
    queryFn: async () => {
      const lists = await Promise.all(usable.map(async (a) => (await importer().owners(a.id)).map((o): Owner => ({ ...o, accountId: a.id, account: a.name }))))
      return lists.flat()
    },
    ...local,
    enabled: usable.length > 0,
    staleTime: 60_000,
  })
  const owner = owners.data?.find((o) => ownerKey(o) === chosenOwner) ?? owners.data?.[0] ?? null

  // Once the repository exists, what was asked for stands.
  const resuming = !!job?.repoUrl && job.step !== "done"
  const running = job?.running ?? false
  const done = job?.step === "done"
  const checked = check.data ?? null
  const keyError = key ? newKeyProblem(key, keyConfirm) : null
  const committing = !resuming || job?.step === "commit"
  const agreed =
    !committing ||
    (!!checked &&
      checked.problems.length === 0 &&
      (!checked.remote || replaceFor === checked.fingerprint) &&
      (checked.secrets === 0 || secretsFor === checked.fingerprint))
  const filled = resuming || (!!owner && isValidRepoName(repo) && !!name.trim() && !!workspace && !keyError)
  const ready = agreed && filled && !check.isFetching && !running

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (done) {
      await importer().open(project.hash)
      await importer().reset(project.hash)
      client.removeQueries({ queryKey: stateKey })
      onOpenChange(false)
      return
    }
    if (!ready) return
    setStartError(null)
    try {
      const started = await importer().start(project.hash, {
        accountId: owner?.accountId ?? "",
        owner: owner?.login ?? "",
        repo,
        private: visibility === "private",
        workspaceId: workspace,
        name: name.trim(),
        projectKey: key,
        fingerprint: checked?.fingerprint ?? "",
        replaceRemote: !!checked && replaceFor === checked.fingerprint,
        includeSecrets: !!checked && secretsFor === checked.fingerprint,
      })
      client.setQueryData(stateKey, started)
    } catch (error) {
      setStartError(shellError(error))
    }
  }

  async function startOver() {
    await importer().reset(project.hash)
    client.setQueryData(stateKey, null)
    void check.refetch()
  }

  const showForm = !running && !done && !resuming
  return (
    <FormDialog
      open={open}
      // The shell carries on without the dialog.
      onOpenChange={(next) => {
        if (!next && done) {
          void importer().reset(project.hash)
          client.removeQueries({ queryKey: stateKey })
        }
        onOpenChange(next)
      }}
      icon={CloudUploadIcon}
      title="Import to cloud"
      description={done ? undefined : "Your project stays on this computer. The cloud gets its own copy through a new Git repository."}
      onSubmit={submit}
      footer={
        <FormDialogFooter hint={running ? "You can close this; it carries on." : done ? undefined : "Keep UCCH open"} hintIcon={done ? undefined : LaptopIcon} busy={running} disabled={!done && !ready}>
          {done ? "Open in cloud" : running ? "Importing…" : resuming ? "Try again" : "Import"}
        </FormDialogFooter>
      }
    >
      {(running || resuming || done) && job && <Progress job={job} />}

      {resuming && !running && (
        <button type="button" className={cn(SECONDARY_BUTTON, "w-fit")} onClick={() => void startOver()}>
          Start over with another repository
        </button>
      )}

      {showForm && (
        <>
          <FormField label="Git provider" labelId={`${id}-host`}>
            <HostChoice hosts={accounts} value={host} onChange={(next) => { setHost(next); setChosenOwner("") }} labelledBy={`${id}-host`} />
          </FormField>

          {usable.length === 0 ? (
            <Callout icon={CircleAlertIcon}>
              No {GIT_PROVIDER_LABELS[host]} account is connected to your cloud account.{" "}
              <button type="button" className="underline underline-offset-2" onClick={() => void desktopBridge()?.openAccount?.(GIT_PROVIDER_HREF)}>
                Connect one in Settings
              </button>
              , then come back.
            </Callout>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField label="Owner" labelId={`${id}-owner`} error={owners.error && shellError(owners.error)}>
                {owners.isPending ? (
                  <Skeleton className="h-[34px] rounded-[8px]" />
                ) : (
                  <PopoverSelect
                    value={owner ? ownerKey(owner) : ""}
                    options={(owners.data ?? []).map((o) => ({
                      value: ownerKey(o),
                      label: o.login,
                      hint: `${o.kind === "org" ? "Organisation" : "You"}${usable.length > 1 ? ` · ${o.account}` : ""}`,
                    }))}
                    onChange={setChosenOwner}
                    heading="Create the repository under"
                    placeholder="Choose an owner"
                    labelledBy={`${id}-owner`}
                    searchable={(owners.data?.length ?? 0) > 6}
                  />
                )}
              </FormField>
              <FormField
                label="Repository name"
                htmlFor={`${id}-repo`}
                error={job?.nameTaken ? `${job.error} Nothing was changed. Choose another name.` : undefined}
              >
                <input
                  id={`${id}-repo`}
                  className={cn(FIELD, "fd-mono")}
                  value={repo}
                  onChange={(e) => setRepo(suggestRepoName(e.target.value))}
                  spellCheck={false}
                  autoComplete="off"
                  maxLength={100}
                  aria-invalid={job?.nameTaken}
                />
              </FormField>
            </div>
          )}

          <FormField label="Visibility" labelId={`${id}-visibility`}>
            <Segmented options={VISIBILITY} value={visibility} onChange={setVisibility} labelledBy={`${id}-visibility`} />
          </FormField>

          <div role="separator" className="h-px bg-(--fd-border-subtle)" />

          <div className={cn("grid gap-4", workspaces.length > 1 && "sm:grid-cols-2")}>
            <FormField label="Project name" htmlFor={`${id}-name`}>
              <input id={`${id}-name`} className={FIELD} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" maxLength={100} />
            </FormField>
            {workspaces.length > 1 && (
              <FormField label="Cloud workspace" labelId={`${id}-workspace`}>
                <PopoverSelect
                  value={workspace}
                  options={workspaces.map((w) => ({ value: w.id, label: w.name }))}
                  onChange={setWorkspace}
                  heading="Create the project in"
                  labelledBy={`${id}-workspace`}
                  searchable={workspaces.length > 6}
                />
              </FormField>
            )}
          </div>
          {workspaces.length === 0 && <Callout icon={CircleAlertIcon}>You cannot create projects in any workspace of your cloud account.</Callout>}

          <div className="flex flex-col gap-1.5">
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField label={<>Project key<Optional /></>} htmlFor={`${id}-key`}>
                <PasswordInput id={`${id}-key`} bare revealLabel="key" className={FIELD} value={key} onChange={(e) => setKey(e.target.value)} autoComplete="new-password" data-1p-ignore data-lpignore="true" maxLength={PROJECT_KEY_MAX} />
              </FormField>
              <FormField label="Confirm the key" htmlFor={`${id}-key-confirm`} dimLabel={!key}>
                <PasswordInput id={`${id}-key-confirm`} bare revealLabel="key" className={FIELD} value={keyConfirm} onChange={(e) => setKeyConfirm(e.target.value)} autoComplete="new-password" data-1p-ignore data-lpignore="true" maxLength={PROJECT_KEY_MAX} disabled={!key} />
              </FormField>
            </div>
            <p className={cn(HELPER, keyError && "text-destructive")}>{keyError ?? "Encrypts the project's environment variables. It cannot be recovered."}</p>
          </div>
        </>
      )}

      {!running && !done && committing && (
        <>
          {showForm && <div role="separator" className="h-px bg-(--fd-border-subtle)" />}
          <Review
            check={checked}
            error={check.error ? shellError(check.error) : null}
            replace={!!checked && replaceFor === checked.fingerprint}
            secrets={!!checked && secretsFor === checked.fingerprint}
            onReplace={(on) => setReplaceFor(on ? (checked?.fingerprint ?? null) : null)}
            onSecrets={(on) => setSecretsFor(on ? (checked?.fingerprint ?? null) : null)}
          />
        </>
      )}

      {(startError ?? (showForm && job?.error && !job.nameTaken)) && (
        <p role="alert" className="text-destructive text-[12px] break-words">{startError ?? job?.error}</p>
      )}
    </FormDialog>
  )
}

/** What the import will do to the project here, and what the person must agree to first. */
function Review({ check, error, replace, secrets, onReplace, onSecrets }: {
  check: ImportCheck | null
  error: string | null
  replace: boolean
  secrets: boolean
  onReplace: (on: boolean) => void
  onSecrets: (on: boolean) => void
}) {
  if (error) return <p role="alert" className="text-destructive text-[12px]">{error}</p>
  if (!check) return <Skeleton className="h-16 rounded-[8px]" />
  return (
    <div className="flex flex-col gap-3">
      {check.problems.map((problem) => (
        <Callout key={problem} icon={CircleAlertIcon}><span className="text-destructive">{problem}</span></Callout>
      ))}

      {check.remote && (
        <Agree checked={replace} onChange={onReplace}>
          Replace this project&apos;s Git remote. It points to <Code>{check.remote}</Code> now. Commits and branches are kept, and the old repository is not touched.
        </Agree>
      )}

      {check.total > 0 && (
        <details className="group text-[12px] text-(--fd-text-label)">
          <summary className="cursor-pointer">
            {check.total === 1 ? "1 file" : `${check.total} files`} will be committed to {check.branch}
          </summary>
          <ul className="fd-mono mt-2 max-h-40 overflow-auto rounded-[8px] border border-(--fd-border-subtle) bg-(--fd-field-muted) px-2.5 py-2 text-[11px] leading-relaxed">
            {check.files.map((file) => (
              <li key={file.path} className={cn("break-all", file.secret && "text-destructive")}>{file.path}</li>
            ))}
            {check.total > check.files.length && <li>and {check.total - check.files.length} more</li>}
          </ul>
        </details>
      )}

      {check.secrets > 0 && (
        <Agree checked={secrets} onChange={onSecrets}>
          Upload {check.secrets === 1 ? "a file that looks" : `${check.secrets} files that look`} like {check.secrets === 1 ? "it holds" : "they hold"} secrets:{" "}
          {check.files.filter((f) => f.secret).slice(0, 3).map((f, i) => <React.Fragment key={f.path}>{i > 0 && ", "}<Code>{f.path}</Code></React.Fragment>)}
          {check.secrets > 3 && ` and ${check.secrets - 3} more`}. To leave them out, add them to <Code>.gitignore</Code> first.
        </Agree>
      )}

      {check.warnings.map((warning) => <Callout key={warning} icon={TriangleAlertIcon}>{warning}</Callout>)}
      {check.hasCommits && <p className={HELPER}>All earlier commits are uploaded too, with anything they contain.</p>}
    </div>
  )
}

function Agree({ checked, onChange, children }: { checked: boolean; onChange: (on: boolean) => void; children: React.ReactNode }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-[8px] border border-(--fd-border-field) px-3 py-2.5 text-[12px] leading-normal text-(--fd-text-label)">
      <input type="checkbox" className="accent-primary mt-0.5 size-3.5 shrink-0" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="min-w-0 break-words">{children}</span>
    </label>
  )
}

function Progress({ job }: { job: ImportState }) {
  const at = job.step === "done" ? STEPS.length : STEPS.findIndex((s) => s.steps.includes(job.step))
  return (
    <div className="flex flex-col gap-3" aria-live="polite">
      <ol className="flex flex-col gap-2.5">
        {STEPS.map(({ label, steps }, i) => {
          const failed = i === at && !job.running
          return (
            <li key={label} aria-current={i === at ? "step" : undefined} className={cn("flex items-center gap-2.5 text-[12.5px]", i > at ? "text-(--fd-text-faint)" : "text-(--fd-text)")}>
              <span className="grid size-4 shrink-0 place-items-center">
                {i < at ? <CheckIcon className="text-success size-4" /> : failed ? <CircleAlertIcon className="text-destructive size-4" /> : i === at ? <Loader2Icon className="size-4 animate-spin" /> : <span className="size-1.5 rounded-full bg-current" />}
              </span>
              {label}
              {i === at && steps[0] === "upload" && job.running && <span className="text-(--fd-text-muted) tabular-nums">{Math.round(job.uploaded * 100)}%</span>}
            </li>
          )
        })}
      </ol>
      {job.error && <p role="alert" className="text-destructive max-h-40 overflow-auto text-[12px] break-words whitespace-pre-wrap">{job.error}</p>}
      {job.step === "done" && job.repoUrl && (
        <p className="text-[12.5px] text-(--fd-text-label)">The project is in your cloud account. Its repository is <Code>{job.repoUrl}</Code>.</p>
      )}
      {job.notes.map((note) => <Callout key={note} icon={TriangleAlertIcon}>{note}</Callout>)}
    </div>
  )
}
