"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  Loader2Icon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  PowerIcon,
  RotateCwIcon,
  ServerIcon,
  ShieldOffIcon,
  TerminalSquareIcon,
  TriangleAlertIcon,
} from "lucide-react"

import { InlineError } from "@/components/layout/inline-error"
import { SettingsSection } from "@/components/layout/settings-section"
import { ListRowsSkeleton } from "@/components/page-skeletons"
import { ReliabilitySection } from "@/components/reliability-section"
import { Outcome, useOutcome } from "@/components/settings-outcome"
import { useStepUp } from "@/components/step-up"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/native-select"
import { Tabs, TabsIndicator, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs"
import { XtermPane } from "@/components/xterm-pane"
import { ApiError } from "@/lib/connect-api"
import { websocketOrigin } from "@/lib/client"
import { qk } from "@/lib/query-keys"
import {
  consoleTicket,
  createJoinToken,
  formatBytes,
  getServer,
  listServers,
  serverAction,
  updateServer,
  versionSkew,
  type CapacityPoint,
  type JoinInstructions,
  type ServerAction,
  type PlacementWeight,
  type ServerSummary,
  type ServerDetail,
} from "@/lib/servers-api"
import { appendOutput, EMPTY_OUTPUT, type TerminalOutput } from "@/lib/terminal-output"
import { cn } from "@/lib/utils"

/**
 * Settings → Admin → Servers (plan10 I6): every node in the fleet, adding
 * one, and each one's system details, console, workspaces and actions.
 */
export function AdminServersSettings() {
  const query = useQuery({ queryKey: qk.servers.all, queryFn: listServers, refetchInterval: 10_000 })
  const [adding, setAdding] = React.useState(false)
  const [open, setOpen] = React.useState<string | null>(null)

  if (query.error) {
    return <InlineError>{query.error instanceof Error ? query.error.message : String(query.error)}</InlineError>
  }
  if (!query.data) return <ListRowsSkeleton rows={4} />
  const { nodes, mainVersion, insecure } = query.data
  const shown = nodes.filter((n) => n.status !== "revoked")
  const selected = shown.find((n) => n.id === open) ?? null

  return (
    <div className="flex flex-col gap-8">
      {insecure && (
        <p className="border-danger bg-danger-soft text-danger flex items-start gap-2 rounded-lg border px-3 py-2 text-sm">
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" />
          This server is reached over plain http. Nodes send logins and files over this link: use it only on a trusted
          network, and put https in front of it otherwise.
        </p>
      )}
      <SettingsSection
        icon={ServerIcon}
        title="Servers"
        description="The machines workspaces live and run on. This server is one of them; others join with a one-time token and dial in."
        action={
          <Button size="sm" onClick={() => setAdding(true)}>
            <PlusIcon />
            Add server
          </Button>
        }
        bare
      >
        <ServersTable nodes={shown} mainVersion={mainVersion} onOpen={setOpen} />
      </SettingsSection>
      <ReliabilitySection />
      <AddServerDialog open={adding} onOpenChange={setAdding} approvalCommand={query.data?.approvalCommand} />
      {selected && (
        <ServerDialog
          summary={selected}
          mainVersion={mainVersion}
          onOpenChange={(next) => {
            if (!next) setOpen(null)
          }}
        />
      )}
    </div>
  )
}

// -- The table ------------------------------------------------------------------

const STATUS_TONE: Record<ServerSummary["status"], "success" | "warning" | "neutral" | "danger"> = {
  active: "success",
  draining: "warning",
  disabled: "neutral",
  pending: "neutral",
  revoked: "danger",
}

const DROP_REASONS: Record<NonNullable<ServerDetail["lastDrop"]>["reason"], string> = {
  lost: "the connection was lost",
  silent: "it stopped answering",
  replaced: "it connected again",
  revoked: "it was revoked",
  disabled: "it was disabled",
  restarted: "it restarted or stopped",
  other: "an error",
}

function relative(iso: string | null): string {
  if (!iso) return "never"
  const seconds = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000))
  if (seconds < 60) return "just now"
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`
  if (seconds < 86_400) return `${Math.round(seconds / 3600)} h ago`
  return `${Math.round(seconds / 86_400)} d ago`
}

function UsageBar({ used, total, label }: { used: number; total: number; label: string }) {
  const fraction = total > 0 ? Math.min(1, Math.max(0, used / total)) : 0
  return (
    <div className="flex min-w-28 flex-col gap-1" title={`${label}: ${formatBytes(total - used)} free of ${formatBytes(total)}`}>
      <span className="bg-muted h-1.5 overflow-hidden rounded-full" aria-hidden>
        <span
          className={cn("block h-full rounded-full", fraction > 0.9 ? "bg-danger" : fraction > 0.75 ? "bg-warning" : "bg-ucch-active")}
          style={{ width: `${fraction * 100}%` }}
        />
      </span>
      <span className="text-muted-foreground text-2xs tabular-nums">{formatBytes(total - used)} free</span>
    </div>
  )
}

/** The last hour of one figure as a line: drawn in the current text colour. */
export function Sparkline({ points, value, className }: { points: CapacityPoint[]; value: (p: CapacityPoint) => number; className?: string }) {
  if (points.length < 2) return <span className={cn("text-muted-foreground text-2xs", className)}>—</span>
  const values = points.map(value)
  const max = Math.max(...values, 0.0001)
  const min = Math.min(...values, 0)
  const span = max - min || 1
  const w = 80
  const h = 20
  const d = values
    .map((v, i) => `${i === 0 ? "M" : "L"}${((i / (values.length - 1)) * w).toFixed(1)},${(h - ((v - min) / span) * h).toFixed(1)}`)
    .join(" ")
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className={cn("text-ucch-active h-5 w-20", className)} aria-hidden preserveAspectRatio="none">
      <path d={d} fill="none" stroke="currentColor" strokeWidth={1.25} vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function ServersTable({
  nodes,
  mainVersion,
  onOpen,
}: {
  nodes: ServerSummary[]
  mainVersion: string | null
  onOpen: (id: string) => void
}) {
  return (
    <div className="-m-4 overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-muted-foreground text-left text-xs">
          <tr className="border-b">
            <th className="px-4 py-2 font-medium">Server</th>
            <th className="px-2 py-2 font-medium">Status</th>
            <th className="px-2 py-2 font-medium">Version</th>
            <th className="px-2 py-2 font-medium">Disk</th>
            <th className="px-2 py-2 font-medium">Memory</th>
            <th className="px-2 py-2 font-medium">Load (1 h)</th>
            <th className="px-2 py-2 font-medium">Workspaces</th>
            <th className="px-4 py-2 font-medium">Last seen</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map((node) => (
            <tr
              key={node.id}
              className="hover:bg-muted focus-visible:ring-ring cursor-pointer border-b outline-none last:border-b-0 focus-visible:ring-2 focus-visible:ring-inset"
              tabIndex={0}
              onClick={() => onOpen(node.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault()
                  onOpen(node.id)
                }
              }}
            >
              <td className="px-4 py-2.5">
                <div className="flex items-center gap-2">
                  <span
                    className={cn("size-2 shrink-0 rounded-full", node.online ? "bg-success" : "bg-muted-foreground")}
                    aria-label={node.online ? "online" : "offline"}
                  />
                  <span className="font-medium">{node.name}</span>
                  {node.local && <Badge>main</Badge>}
                  {node.availability === "intermittent" && <Badge tone="outline">sometimes off</Badge>}
                </div>
                {(node.hostname || node.labels.length > 0) && (
                  <div className="text-muted-foreground mt-0.5 flex flex-wrap gap-1 pl-4 text-xs">
                    {node.hostname && <span>{node.hostname}</span>}
                    {node.labels.map((l) => (
                      <Badge key={l} tone="outline">
                        {l}
                      </Badge>
                    ))}
                  </div>
                )}
              </td>
              <td className="px-2 py-2.5">
                <Badge tone={node.online ? STATUS_TONE[node.status] : "neutral"}>
                  {node.online ? node.status : node.status === "active" ? "offline" : node.status}
                </Badge>
              </td>
              <td className="px-2 py-2.5">
                <span className="tabular-nums">{node.version ?? "—"}</span>
                {versionSkew(node, mainVersion) && (
                  <Badge tone="warning" className="ml-1.5">
                    update
                  </Badge>
                )}
              </td>
              <td className="px-2 py-2.5">
                {node.capacity ? <UsageBar label="Disk" used={node.capacity.diskTotal - node.capacity.diskFree} total={node.capacity.diskTotal} /> : "—"}
              </td>
              <td className="px-2 py-2.5">
                {node.capacity ? <UsageBar label="Memory" used={node.capacity.memTotal - node.capacity.memFree} total={node.capacity.memTotal} /> : "—"}
              </td>
              <td className="px-2 py-2.5">
                <div className="flex items-center gap-2">
                  <Sparkline points={node.history} value={(p) => p.load1} />
                  {node.capacity && <span className="text-muted-foreground text-xs tabular-nums">{node.capacity.load1.toFixed(2)}</span>}
                </div>
              </td>
              <td className="px-2 py-2.5 tabular-nums">{node.workspaces}</td>
              <td className="text-muted-foreground px-4 py-2.5 text-xs">{node.local ? "now" : relative(node.lastSeenAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// -- Add server -----------------------------------------------------------------------

function CopyBlock({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = React.useState(false)
  return (
    <div className="relative">
      <pre className="bg-muted max-h-64 overflow-auto rounded-lg p-3 pr-10 font-mono text-xs whitespace-pre-wrap break-all">{text}</pre>
      <Button
        variant="ghost"
        size="icon-sm"
        className="absolute top-1.5 right-1.5"
        aria-label={`Copy ${label}`}
        onClick={() => {
          void navigator.clipboard?.writeText(text).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
          })
        }}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </Button>
    </div>
  )
}

function Countdown({ until }: { until: string }) {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const left = Math.max(0, Math.round((new Date(until).getTime() - now) / 1000))
  if (left === 0) return <Badge tone="danger">token expired</Badge>
  return (
    <Badge tone={left < 120 ? "warning" : "neutral"}>
      token valid {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
    </Badge>
  )
}

function AddServerDialog({ open, onOpenChange, approvalCommand }: { open: boolean; onOpenChange: (open: boolean) => void; approvalCommand?: string }) {
  const queryClient = useQueryClient()
  const { busy, error, run } = useOutcome()
  const { guarded, field } = useStepUp()
  const [name, setName] = React.useState("")
  const [availability, setAvailability] = React.useState<"always_on" | "intermittent">("always_on")
  const [labels, setLabels] = React.useState("")
  const [minted, setMinted] = React.useState<JoinInstructions | null>(null)

  const close = (next: boolean) => {
    onOpenChange(next)
    if (!next) {
      setMinted(null)
      setName("")
      setLabels("")
      void queryClient.invalidateQueries({ queryKey: qk.servers.all })
    }
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Add a server</DialogTitle>
          <DialogDescription>
            The server runs a UCCH node in Docker and dials this one; it needs no open ports. The join token works once,
            for 15 minutes.
          </DialogDescription>
        </DialogHeader>
        {!minted ? (
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              void run(async () => {
                const result = await guarded(() =>
                  createJoinToken({
                    name: name.trim(),
                    availability,
                    labels: labels
                      .split(",")
                      .map((l) => l.trim().toLowerCase())
                      .filter(Boolean),
                  }),
                )
                setMinted(result)
                return "Token created."
              })
            }}
          >
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="server-name">Name</Label>
              <Input id="server-name" value={name} placeholder="vps-1" required maxLength={64} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="server-availability">Availability</Label>
              <NativeSelect id="server-availability" value={availability} onChange={(v) => setAvailability(v as typeof availability)}>
                <option value="always_on">Always on (a VPS or a server)</option>
                <option value="intermittent">Sometimes off (a desktop or laptop)</option>
              </NativeSelect>
              <p className="text-muted-foreground text-xs">
                A computer that sleeps cannot hold a workspace&apos;s backup copy, and its workspaces are unavailable while it is off.
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="server-labels">Labels</Label>
              <Input id="server-labels" value={labels} placeholder="office, gpu" onChange={(e) => setLabels(e.target.value)} />
            </div>
            {field}
            <div className="flex items-center gap-3">
              <Button type="submit" disabled={busy || !name.trim()}>
                {busy && <Loader2Icon className="animate-spin" />}
                Create join token
              </Button>
              <Outcome error={error} done={null} />
            </div>
            {approvalCommand && (
              <div className="flex min-w-0 flex-col gap-1.5 border-t pt-4">
                <p className="text-sm font-medium">Or start on the server</p>
                <p className="text-muted-foreground text-xs">
                  Run this on a Linux server. It shows a link and a code; open the link here and approve it. No token to copy.
                </p>
                <CopyBlock label="approval command" text={approvalCommand} />
              </div>
            )}
          </form>
        ) : (
          <JoinSteps minted={minted} />
        )}
      </DialogContent>
    </Dialog>
  )
}

function JoinSteps({ minted }: { minted: JoinInstructions }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-muted-foreground text-xs">Run one of these on the new server. It appears in the list once it connects.</p>
        <Countdown until={minted.expiresAt} />
      </div>
      <Tabs defaultValue="command">
        <TabsList>
          <TabsTab value="command">One command</TabsTab>
          <TabsTab value="compose">Docker Compose</TabsTab>
          <TabsTab value="dokploy">Dokploy</TabsTab>
          <TabsTab value="windows">Windows</TabsTab>
          <TabsIndicator />
        </TabsList>
        <TabsPanel value="command">
          <p className="text-xs">On a VPS or a Linux desktop, as root or a sudoer. It installs Docker if it is missing, asking first.</p>
          <CopyBlock label="command" text={minted.command} />
          <p className="text-muted-foreground text-xs">
            Add <code>-s -- --updater</code> after <code>sh</code> to allow one-click updates from this page (an updater
            container gets the Docker socket). Afterwards <code>ucch-node</code> on the server has <code>status</code>,{" "}
            <code>doctor</code>, <code>logs</code>, <code>update</code> and <code>uninstall</code>.
          </p>
        </TabsPanel>
        <TabsPanel value="compose">
          <p className="text-xs">Save as docker-compose.yml with this .env beside it, then <code>docker compose up -d --build</code>.</p>
          <CopyBlock label="compose file" text={minted.compose} />
          <CopyBlock label=".env" text={minted.env} />
        </TabsPanel>
        <TabsPanel value="dokploy">
          <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-xs">
            {minted.dokploy.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <CopyBlock label="environment" text={minted.env} />
        </TabsPanel>
        <TabsPanel value="windows">
          <p className="text-xs">
            Needs Docker Desktop with the WSL 2 backend. In PowerShell as administrator; then turn on “Start Docker Desktop
            when you sign in” so the node comes back after a restart.
          </p>
          <CopyBlock label="PowerShell command" text={minted.powershell} />
        </TabsPanel>
      </Tabs>
    </div>
  )
}

// -- One server --------------------------------------------------------------------------

function duration(seconds: number): string {
  const d = Math.floor(seconds / 86_400)
  const h = Math.floor((seconds % 86_400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`
}

function ServerDialog({
  summary,
  mainVersion,
  onOpenChange,
}: {
  summary: ServerSummary
  mainVersion: string | null
  onOpenChange: (open: boolean) => void
}) {
  const detail = useQuery({ queryKey: qk.servers.one(summary.id), queryFn: () => getServer(summary.id), refetchInterval: 10_000 })
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span className={cn("size-2 rounded-full", summary.online ? "bg-success" : "bg-muted-foreground")} />
            {summary.name}
          </DialogTitle>
          <DialogDescription>
            {summary.local ? "The main server: the catalog, sign-ins and the web app run here." : `${summary.hostname ?? "Server"} · ${summary.os ?? "?"}/${summary.arch ?? "?"}`}
          </DialogDescription>
        </DialogHeader>
        <Tabs defaultValue="system" className="min-w-0">
          <TabsList>
            <TabsTab value="system">System</TabsTab>
            {!summary.local && <TabsTab value="console">Console</TabsTab>}
            <TabsTab value="workspaces">Hosted here</TabsTab>
            <TabsTab value="actions">Actions</TabsTab>
            <TabsIndicator />
          </TabsList>
          <TabsPanel value="system">
            {detail.error ? (
              <InlineError>{detail.error instanceof Error ? detail.error.message : String(detail.error)}</InlineError>
            ) : !detail.data ? (
              <ListRowsSkeleton rows={4} />
            ) : (
              <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1.5 text-sm">
                {detail.data.info ? (
                  <>
                    <dt className="text-muted-foreground">System</dt>
                    <dd>
                      {detail.data.info.os} {detail.data.info.release} ({detail.data.info.arch})
                    </dd>
                    <dt className="text-muted-foreground">CPUs</dt>
                    <dd>{detail.data.info.cpus}</dd>
                    <dt className="text-muted-foreground">Memory</dt>
                    <dd>{formatBytes(detail.data.info.memTotal)}</dd>
                    <dt className="text-muted-foreground">Uptime</dt>
                    <dd>{duration(detail.data.info.uptime)}</dd>
                    <dt className="text-muted-foreground">Docker</dt>
                    <dd>{detail.data.info.docker ?? "not reachable from the node"}</dd>
                  </>
                ) : (
                  <>
                    <dt className="text-muted-foreground">System</dt>
                    <dd>{detail.data.infoError === "offline" ? "Offline: nothing to ask." : (detail.data.infoError ?? "—")}</dd>
                  </>
                )}
                <dt className="text-muted-foreground">Version</dt>
                <dd>
                  {summary.version ?? "—"}
                  {versionSkew(summary, mainVersion) && <span className="text-warning ml-2 text-xs">main runs {mainVersion}</span>}
                </dd>
                {summary.capacity && (
                  <>
                    <dt className="text-muted-foreground">Disk</dt>
                    <dd className="flex items-center gap-3">
                      {formatBytes(summary.capacity.diskFree)} free of {formatBytes(summary.capacity.diskTotal)}
                      <Sparkline points={detail.data.history} value={(p) => p.diskFree} />
                    </dd>
                    <dt className="text-muted-foreground">Memory free</dt>
                    <dd className="flex items-center gap-3">
                      {formatBytes(summary.capacity.memFree)}
                      <Sparkline points={detail.data.history} value={(p) => p.memFree} />
                    </dd>
                    <dt className="text-muted-foreground">Load</dt>
                    <dd className="flex items-center gap-3">
                      {summary.capacity.load1.toFixed(2)} on {summary.capacity.cpus} CPUs · {summary.capacity.runs} runs
                      <Sparkline points={detail.data.history} value={(p) => p.load1} />
                    </dd>
                  </>
                )}
                {detail.data.since && (
                  <>
                    <dt className="text-muted-foreground">Connected</dt>
                    <dd>{relative(detail.data.since)}</dd>
                  </>
                )}
                {detail.data.rttMs != null && (
                  <>
                    <dt className="text-muted-foreground">Latency</dt>
                    <dd>{detail.data.rttMs < 1 ? "under 1" : Math.round(detail.data.rttMs)} ms</dd>
                  </>
                )}
                {detail.data.lastDrop && (
                  <>
                    <dt className="text-muted-foreground">Last disconnect</dt>
                    <dd title={detail.data.lastDrop.detail}>{relative(detail.data.lastDrop.at)} · {DROP_REASONS[detail.data.lastDrop.reason]}</dd>
                  </>
                )}
              </dl>
            )}
          </TabsPanel>
          {!summary.local && (
            <TabsPanel value="console">
              <ConsolePanel serverId={summary.id} online={summary.online} />
            </TabsPanel>
          )}
          <TabsPanel value="workspaces">
            {!detail.data ? (
              <ListRowsSkeleton rows={3} />
            ) : detail.data.workspaces.length + (detail.data.hosted?.projects.length ?? 0) + (detail.data.hosted?.sessions.length ?? 0) === 0 ? (
              <p className="text-muted-foreground text-sm">Nothing lives on this server.</p>
            ) : (
              <ul className="flex flex-col divide-y rounded-lg border">
                {detail.data.hosted?.projects.map((p) => (
                  <li key={p.id} className="flex items-center gap-2 px-3 py-2 text-sm">
                    <span className="min-w-0 truncate font-medium">{p.name}</span>
                    <Badge tone="outline">project</Badge>
                  </li>
                ))}
                {detail.data.hosted?.sessions.map((s) => (
                  <li key={s.id} className="flex items-center gap-2 px-3 py-2 text-sm">
                    <span className="min-w-0 truncate font-medium">{s.title}</span>
                    <Badge tone="outline">session</Badge>
                  </li>
                ))}
                {detail.data.workspaces.map((w) => (
                  <li key={w.workspaceId} className="flex items-center gap-2 px-3 py-2 text-sm">
                    <span className="font-medium">{w.name}</span>
                    <Badge tone={w.role === "primary" ? "active" : "outline"}>{w.role === "primary" ? "primary" : "backup copy"}</Badge>
                    {w.placementState !== "ok" && <Badge tone="warning">{w.placementState.replace("_", " ")}</Badge>}
                  </li>
                ))}
              </ul>
            )}
          </TabsPanel>
          <TabsPanel value="actions">
            <ServerActions summary={summary} mainVersion={mainVersion} onGone={() => onOpenChange(false)} />
          </TabsPanel>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}

function ServerActions({ summary, mainVersion, onGone }: { summary: ServerSummary; mainVersion: string | null; onGone: () => void }) {
  const queryClient = useQueryClient()
  const { busy, error, done, run } = useOutcome()
  const { guarded, field } = useStepUp()
  const [name, setName] = React.useState(summary.name)
  const [labels, setLabels] = React.useState(summary.labels.join(", "))
  const [weight, setWeight] = React.useState<PlacementWeight>(summary.placementWeight ?? "normal")
  const [manual, setManual] = React.useState<string | null>(null)
  const refresh = () => void queryClient.invalidateQueries({ queryKey: qk.servers.all })

  const act = (action: ServerAction, message: string) =>
    void run(async () => {
      const result = await guarded(() => serverAction(summary.id, action)).catch((e: unknown) => {
        // Projects or sessions still on it: revoked only when that is accepted too.
        if (action !== "revoke" || !(e instanceof ApiError) || e.code !== "hosts_work" || !window.confirm(`${e.message}\n\nRevoke it anyway?`)) throw e
        return guarded(() => serverAction(summary.id, action, { confirmHosted: true }))
      })
      if (action === "update" && result.started === false) setManual(result.command ?? null)
      refresh()
      if (action === "revoke") onGone()
      return action === "update" && result.started === false ? "This server cannot update itself; run the command below on it." : message
    })

  return (
    <div className="flex flex-col gap-5">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            const patch = {
              name: name.trim(),
              labels: labels
                .split(",")
                .map((l) => l.trim().toLowerCase())
                .filter(Boolean),
              placementWeight: weight,
            }
            await updateServer(summary.id, patch)
            refresh()
            return "Saved."
          })
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="server-rename">Name</Label>
            <Input id="server-rename" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="server-relabel">Labels</Label>
            <Input id="server-relabel" value={labels} onChange={(e) => setLabels(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="server-weight">Automatic choice</Label>
            <NativeSelect id="server-weight" value={weight} onChange={(v) => setWeight(v as PlacementWeight)}>
              <option value="prefer">Prefer it</option>
              <option value="normal">Normal</option>
              <option value="less">Use it less often</option>
              <option value="manual">Only when a person names it</option>
            </NativeSelect>
            <p className="text-muted-foreground text-xs">For sessions and subagents started on “Automatic”.</p>
          </div>
        </div>
        <div>
          <Button type="submit" size="sm" variant="outline" disabled={busy}>
            Save
          </Button>
        </div>
      </form>
      {!summary.local && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={busy || !summary.online} onClick={() => act("update", "The update started; the server reconnects when it is done.")}>
            <DownloadIcon />
            {versionSkew(summary, mainVersion) ? `Update to ${mainVersion}` : "Update"}
          </Button>
          <Button size="sm" variant="outline" disabled={busy || !summary.online} onClick={() => act("restart", "Restarting; it reconnects in a few seconds.")}>
            <RotateCwIcon />
            Restart
          </Button>
          {summary.status === "active" ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => act("drain", "Draining: no new workspaces go here.")}>
              <PauseIcon />
              Drain
            </Button>
          ) : (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => act("enable", "Enabled.")}>
              <PlayIcon />
              Enable
            </Button>
          )}
          {summary.status !== "disabled" && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => act("disable", "Disabled and disconnected.")}>
              <PowerIcon />
              Disable
            </Button>
          )}
          <Button
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() => {
              if (window.confirm(`Revoke ${summary.name}? It is disconnected for good, wipes its cached logins, and needs a new join token to come back.`)) {
                act("revoke", "Revoked.")
              }
            }}
          >
            <ShieldOffIcon />
            Revoke
          </Button>
        </div>
      )}
      {field}
      {manual && <CopyBlock label="update command" text={`cd /opt/ucch-node && ${manual}`} />}
      <Outcome error={error} done={done} />
    </div>
  )
}

// -- Console -------------------------------------------------------------------------------

const MAX_CHUNKS = 2_000

function ConsolePanel({ serverId, online }: { serverId: string; online: boolean }) {
  const { busy, error, run } = useOutcome()
  const { guarded, field } = useStepUp()
  const [output, setOutput] = React.useState<TerminalOutput>(EMPTY_OUTPUT)
  const [state, setState] = React.useState<"idle" | "open" | "closed">("idle")
  const socket = React.useRef<WebSocket | null>(null)
  const size = React.useRef({ cols: 100, rows: 28 })

  React.useEffect(() => () => socket.current?.close(), [])

  const start = () =>
    void run(async () => {
      const { ticket } = await guarded(() => consoleTicket(serverId))
      setOutput(EMPTY_OUTPUT)
      const ws = new WebSocket(
        `${websocketOrigin()}/api/admin/nodes/console?ticket=${encodeURIComponent(ticket)}&cols=${size.current.cols}&rows=${size.current.rows}`,
      )
      socket.current = ws
      ws.onopen = () => setState("open")
      ws.onmessage = (event) => setOutput((o) => appendOutput(o, [String(event.data)], MAX_CHUNKS))
      ws.onclose = () => {
        if (socket.current === ws) setState("closed")
      }
      return ""
    })

  if (state === "idle") {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-muted-foreground text-sm">
          A shell on this server in its data folder (<code>/data</code>), as the node&apos;s own user inside its container.
          Opening one is recorded in the activity log.
        </p>
        {field}
        <div className="flex items-center gap-3">
          <Button size="sm" disabled={busy || !online} onClick={start}>
            {busy ? <Loader2Icon className="animate-spin" /> : <TerminalSquareIcon />}
            Open console
          </Button>
          {!online && <span className="text-muted-foreground text-xs">The server is offline.</span>}
          <Outcome error={error} done={null} />
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="bg-background h-80 overflow-hidden rounded-lg border p-1">
        <XtermPane
          hidden={false}
          data={output}
          onInput={(data) => socket.current?.send(JSON.stringify({ t: "input", data }))}
          onResize={(cols, rows) => {
            size.current = { cols, rows }
            if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify({ t: "resize", cols, rows }))
          }}
        />
      </div>
      {state === "closed" && (
        <div className="flex items-center gap-3">
          <span className="text-muted-foreground text-xs">The console closed.</span>
          <Button size="sm" variant="outline" onClick={() => setState("idle")}>
            Open another
          </Button>
        </div>
      )}
    </div>
  )
}
