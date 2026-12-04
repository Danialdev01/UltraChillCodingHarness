"use client"

import * as React from "react"
import { ArrowRightLeftIcon, BotIcon, FoldVerticalIcon, BrainIcon, GitForkIcon, ListChecksIcon, Loader2Icon, PlugIcon, SparklesIcon } from "lucide-react"
import type { ProviderId } from "@ucch/protocol"

import { CodeIndexSection, ProjectLinksSection } from "@/components/code-index-settings"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { NativeSelect } from "@/components/ui/native-select"
import type { Workspace } from "@/lib/session"
import {
  fetchHarnessSettings,
  setAgentSettings,
  type WorkspaceHarnessSettings as HarnessSettings,
} from "@/lib/workspace-api"
import { SettingsSection } from "@/components/layout/settings-section"

export function WorkspaceHarnessSettings({ workspace }: { workspace: Workspace }) {
  const manages = workspace.permissions.includes("credentials.manage")
  const [settings, setSettings] = React.useState<HarnessSettings | null>(null)
  const [loadError, setLoadError] = React.useState<string | null>(null)

  React.useEffect(() => {
    fetchHarnessSettings(workspace.id).then(setSettings, (e: unknown) =>
      setLoadError(e instanceof Error ? e.message : String(e)),
    )
  }, [workspace.id])

  return (
    <div className="flex flex-col gap-4">
      <SettingsSection
        icon={BotIcon}
        title="Harness subscription"
        description="Each message uses the sender's AI provider account. Set up your provider in Settings → AI Provider."
        bare
      >
        {loadError && <p role="alert" className="text-destructive mt-4 text-sm">{loadError}</p>}
      </SettingsSection>
      {settings && (
        <AutoHandoffSection workspaceId={workspace.id} settings={settings} manages={manages} onChange={setSettings} />
      )}
      {settings && (
        <IsolatedFanOutSection workspaceId={workspace.id} settings={settings} manages={manages} onChange={setSettings} />
      )}
      {settings && (
        <OmpVerifySection workspaceId={workspace.id} settings={settings} manages={manages} onChange={setSettings} />
      )}
      {settings && (
        <MemorySection workspaceId={workspace.id} settings={settings} manages={manages} onChange={setSettings} />
      )}
      {settings && (
        <>
          <OmpBridgeSection workspaceId={workspace.id} settings={settings} manages={manages} onChange={setSettings} />
          <CodeIndexSection
            workspaceId={workspace.id}
            settings={settings}
            manages={manages}
            canWrite={workspace.permissions.includes("project.write")}
            onChange={setSettings}
          />
          <ProjectLinksSection workspaceId={workspace.id} workspaceHash={workspace.hash} />
          <WidgetsSection workspaceId={workspace.id} settings={settings} manages={manages} onChange={setSettings} />
          <IdleCompactionSection workspaceId={workspace.id} settings={settings} manages={manages} onChange={setSettings} />
        </>
      )}
    </div>
  )
}

/** Where a limited turn can go on: the agents with a session of their own. */
const FALLBACKS: { id: ProviderId; label: string }[] = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "omp", label: "Default" },
]

/**
 * Automatic switch on a usage limit (solution §5.4): a turn stopped by its
 * harness's limit -- a Claude Code or Codex plan's, or the OpenRouter key's
 * -- goes on in the same session on the fallback, asked the same message.
 * Without it the session asks which harness to carry on with. Once per
 * chain: a fallback limited too asks rather than switching back.
 */
function AutoHandoffSection({
  workspaceId,
  settings,
  manages,
  onChange,
}: {
  workspaceId: string
  settings: HarnessSettings
  manages: boolean
  onChange: (settings: HarnessSettings) => void
}) {
  const { busy, error, done, run } = useOutcome()
  const { enabled, fallbackProvider } = settings.agent.autoHandoff
  const save = (next: { enabled: boolean; fallbackProvider: ProviderId | null }) =>
    void run(async () => {
      onChange(await setAgentSettings(workspaceId, { autoHandoff: next }))
      return "Saved."
    })

  return (
    <SettingsSection icon={ArrowRightLeftIcon} title="Hand off on a usage limit" description={<>When a turn stops because its harness&apos;s usage limit is reached, switch the session to another agent
        without asking, in the same session and files, and send the message that was stopped again. A brief of the
        work so far is written first, on the OpenRouter key. With this off, the session asks which agent to carry on
        with instead.</>} bare>
      <div className="mt-4 flex max-w-xl flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <Switch
            checked={enabled}
            disabled={!manages || busy || (!enabled && !fallbackProvider)}
            onCheckedChange={(checked) => save({ enabled: checked, fallbackProvider })}
            aria-label="Hand off on a usage limit"
          />
          On
        </label>
        <div className="w-48">
          <NativeSelect
            id="auto-handoff-fallback"
            value={fallbackProvider ?? ""}
            disabled={!manages || busy}
            onChange={(v) => {
              const next = FALLBACKS.find((f) => f.id === v)?.id ?? null
              save({ enabled: enabled && next !== null, fallbackProvider: next })
            }}
          >
            <option value="">Choose an agent…</option>
            {FALLBACKS.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </NativeSelect>
        </div>
      </div>
      {!manages && <p className="text-muted-foreground mt-3 text-xs">Only an owner or admin can change this.</p>}
      <Outcome error={error} done={done} />
    </SettingsSection>
  )
}

/**
 * Isolated fan-out edits (OMP OM5.5, solution §6.5): an OMP turn's workers
 * may each edit a copy of the files, their changes patched back when they
 * finish. Off by default -- a thread already has a worktree of its own.
 */
function IsolatedFanOutSection({
  workspaceId,
  settings,
  manages,
  onChange,
}: {
  workspaceId: string
  settings: HarnessSettings
  manages: boolean
  onChange: (settings: HarnessSettings) => void
}) {
  const { busy, error, done, run } = useOutcome()
  const { enabled } = settings.agent.isolatedFanOut
  const save = (next: boolean) =>
    void run(async () => {
      onChange(await setAgentSettings(workspaceId, { isolatedFanOut: { enabled: next } }))
      return "Saved."
    })

  return (
    <SettingsSection icon={GitForkIcon} title="Isolated parallel edits" description={<>Lets a Custom turn give each of its parallel workers its own copy of the files to edit. When a worker
        finishes, its changes are applied back to the thread&apos;s files as a patch. A worker whose changes clash
        with another&apos;s shows as failed, with its changes left out.</>} bare>
      <label className="mt-4 flex items-center gap-2 text-sm">
        <Switch
          checked={enabled}
          disabled={!manages || busy}
          onCheckedChange={(checked) => save(checked)}
          aria-label="Isolated parallel edits"
        />
        On
      </label>
      {!manages && <p className="text-muted-foreground mt-3 text-xs">Only an owner or admin can change this.</p>}
      <Outcome error={error} done={done} />
    </SettingsSection>
  )
}

/**
 * Verify with OMP (OMP OM7.9, solution §9.4): the task pipeline's
 * verification step runs on Custom (OMP), whichever agent did the work, and
 * its verdict cites file and line for what is unmet.
 */
function OmpVerifySection({
  workspaceId,
  settings,
  manages,
  onChange,
}: {
  workspaceId: string
  settings: HarnessSettings
  manages: boolean
  onChange: (settings: HarnessSettings) => void
}) {
  const { busy, error, done, run } = useOutcome()
  const { enabled } = settings.agent.ompVerify
  const save = (next: boolean) =>
    void run(async () => {
      onChange(await setAgentSettings(workspaceId, { ompVerify: { enabled: next } }))
      return "Saved."
    })

  return (
    <SettingsSection icon={ListChecksIcon} title="Verify tasks with Custom" description={<>A task&apos;s check runs on Custom, whichever agent did the work. Custom compares the result with the task&apos;s
        acceptance criteria, and names the file and line of anything that is not met. The check is billed to this
        workspace&apos;s OpenRouter key. When this is off, the agent that did the work checks it.</>} bare>
      <label className="mt-4 flex items-center gap-2 text-sm">
        <Switch
          checked={enabled}
          disabled={!manages || busy}
          onCheckedChange={(checked) => save(checked)}
          aria-label="Verify tasks with Custom"
        />
        On
      </label>
      {!manages && <p className="text-muted-foreground mt-3 text-xs">Only an owner or admin can change this.</p>}
      <Outcome error={error} done={done} />
    </SettingsSection>
  )
}

/**
 * mnemopi memory on Custom turns (OMP OM7.1, solution §7): one bank per
 * session, recalled by the rules in the server's `session-memory.ts`. `llmMode` says whether the bank may use
 * the fast model to extract and match facts, or full-text search only.
 * `retainCliTurns` (OM7.2) feeds Claude Code and Codex turns' answers in.
 */
function MemorySection({
  workspaceId,
  settings,
  manages,
  onChange,
}: {
  workspaceId: string
  settings: HarnessSettings
  manages: boolean
  onChange: (settings: HarnessSettings) => void
}) {
  const { busy, error, done, run } = useOutcome()
  const memory = settings.agent.memory
  const save = (next: typeof memory) =>
    void run(async () => {
      onChange(await setAgentSettings(workspaceId, { memory: next }))
      return "Saved."
    })

  return (
    <SettingsSection icon={BrainIcon} title="Project memory" description={<>Lets Custom turns remember what they learn, such as conventions, decisions and pitfalls, and
        recall it in later sessions. In a project workspace a session recalls the project&apos;s active and settled
        sessions; in a session workspace, only the active sessions that share keywords with it. Memory is kept
        privately on the server rather than in the repository. Where it disagrees with the files or the request,
        those win.</>} bare>
      <p className="text-muted-foreground mt-2 max-w-prose text-sm">
        Settled sessions are deleted for good when the workspace is next opened: after two weeks in a project
        workspace, after one week in a session workspace. Their data and their memory cannot be recovered.
      </p>
      <p className="text-warning mt-2 max-w-prose text-sm">
        Never ask an agent to remember secrets: memory is stored as plain text and recalled into later turns.
      </p>
      <div className="mt-4 flex max-w-xl flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <Switch
            checked={memory.enabled}
            disabled={!manages || busy}
            onCheckedChange={(checked) => save({ ...memory, enabled: checked })}
            aria-label="Project memory"
          />
          On
        </label>
        <div className="w-72">
          <NativeSelect
            id="memory-llm-mode"
            value={memory.llmMode}
            disabled={!manages || busy}
            onChange={(v) => save({ ...memory, llmMode: v === "none" ? "none" : "smol" })}
          >
            <option value="smol">Use the fast model to sort facts</option>
            <option value="none">Text search only (no model calls)</option>
          </NativeSelect>
        </div>
      </div>
      <label className="mt-3 flex max-w-prose items-start gap-2 text-sm">
        <Switch
          className="mt-0.5"
          checked={memory.retainCliTurns}
          disabled={!manages || busy || !memory.enabled}
          onCheckedChange={(checked) => save({ ...memory, retainCliTurns: checked })}
          aria-label="Remember from Claude Code and Codex turns"
        />
        <span>
          Remember from Claude Code and Codex turns too. After each of their turns, the fast model reads the
          turn&apos;s final answer, never its tool output, and keeps any lasting fact. Billed to the OpenRouter key.
          With the OMP tools on, those turns can also search and add to the memory themselves.
        </span>
      </label>
      {!manages && <p className="text-muted-foreground mt-3 text-xs">Only an owner or admin can change this.</p>}
      <Outcome error={error} done={done} />
    </SettingsSection>
  )
}

/**
 * The OMP bridge (OMP OM6.4–OM6.5, solution §10): Claude Code and Codex
 * turns are offered OMP's tools as an MCP server. Each call is billed to the OpenRouter key
 * the Custom provider uses; without one, turns run without the tools.
 */
function OmpBridgeSection({
  workspaceId,
  settings,
  manages,
  onChange,
}: {
  workspaceId: string
  settings: HarnessSettings
  manages: boolean
  onChange: (settings: HarnessSettings) => void
}) {
  const { busy, error, done, run } = useOutcome()
  const { enabled } = settings.agent.ompBridge
  const save = (next: boolean) =>
    void run(async () => {
      onChange(await setAgentSettings(workspaceId, { ompBridge: { enabled: next } }))
      return "Saved."
    })

  return (
    <SettingsSection icon={PlugIcon} title={<>OMP tools for Claude Code &amp; Codex</>} description={<>Gives Claude Code and Codex turns the Custom agent&apos;s tools: subagents that explore and report back, symbol-aware
        navigation and renames, codemods across many files, and a second-opinion review. Each call is billed to the
        OpenRouter key Custom turns use; with no key, turns run without these tools. In Claude Code under Normal
        permissions the read-only tools run unasked and the rest ask first. Codex runs them without asking, as it
        runs its own commands.</>} bare>
      <label className="mt-4 flex items-center gap-2 text-sm">
        <Switch
          checked={enabled}
          disabled={!manages || busy}
          onCheckedChange={(checked) => save(checked)}
          aria-label="OMP tools for Claude Code and Codex"
        />
        On
      </label>
      {!manages && <p className="text-muted-foreground mt-3 text-xs">Only an owner or admin can change this.</p>}
      <Outcome error={error} done={done} />
    </SettingsSection>
  )
}

/**
 * Interactive widgets in chat: agents are taught the ```widget fence and
 * `show_widget`, and answers run them in a sandboxed frame. Off: agents are
 * not told, and widgets already in a thread show as code.
 */
function WidgetsSection({
  workspaceId,
  settings,
  manages,
  onChange,
}: {
  workspaceId: string
  settings: HarnessSettings
  manages: boolean
  onChange: (settings: HarnessSettings) => void
}) {
  const { busy, error, done, run } = useOutcome()
  const enabled = settings.agent.widgets?.enabled !== false
  const save = (next: boolean) =>
    void run(async () => {
      onChange(await setAgentSettings(workspaceId, { widgets: { enabled: next } }))
      return "Saved."
    })

  return (
    <SettingsSection icon={SparklesIcon} title="Interactive widgets" description={<>Lets agents draw charts, diagrams and small
        calculators inline in their answers. Widgets run in a locked-down frame: they cannot reach the network, this
        app, or your session. Applies to the built-in agent, Claude Code and Codex.</>} bare>
      <label className="mt-4 flex items-center gap-2 text-sm">
        <Switch
          checked={enabled}
          disabled={!manages || busy}
          onCheckedChange={(checked) => save(checked)}
          aria-label="Allow interactive widgets"
        />
        Allow interactive widgets
      </label>
      {!manages && <p className="text-muted-foreground mt-3 text-xs">Only an owner or admin can change this.</p>}
      <Outcome error={error} done={done} />
    </SettingsSection>
  )
}

/**
 * Idle compaction (plan2 §3.3): a big Claude Code session that sits idle
 * is compacted in place just before its prompt cache runs out, so the
 * summary is written from the cache and the next message starts small.
 */
function IdleCompactionSection({
  workspaceId,
  settings,
  manages,
  onChange,
}: {
  workspaceId: string
  settings: HarnessSettings
  manages: boolean
  onChange: (settings: HarnessSettings) => void
}) {
  const { busy, error, done, run } = useOutcome()
  const enabled = settings.agent.idleCompaction?.enabled !== false
  const save = (next: boolean) =>
    void run(async () => {
      onChange(await setAgentSettings(workspaceId, { idleCompaction: { enabled: next } }))
      return "Saved."
    })

  return (
    <SettingsSection icon={FoldVerticalIcon} title="Compact idle sessions" description={<>When a Claude Code session over
        200k tokens sits idle, compact it in the same session just before its prompt cache expires. The summary is
        written while the history is still cached, and your next message starts from it instead of paying for the
        whole conversation again.</>} bare>
      <label className="mt-4 flex items-center gap-2 text-sm">
        <Switch
          checked={enabled}
          disabled={!manages || busy}
          onCheckedChange={(checked) => save(checked)}
          aria-label="Compact idle sessions"
        />
        Compact idle sessions while their cache is warm
      </label>
      {!manages && <p className="text-muted-foreground mt-3 text-xs">Only an owner or admin can change this.</p>}
      <Outcome error={error} done={done} />
    </SettingsSection>
  )
}
