"use client"

import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { CheckIcon, CopyIcon, EyeIcon, EyeOffIcon, Loader2Icon, PowerOffIcon, RotateCwIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Switch } from "@/components/ui/switch"

import { UsageCard } from "./usage-parts"

/**
 * Admin → Servers: the live-metrics URL (apps/server/src/metrics-url-routes.ts).
 * A secret address that serves the server's request, query and real-user
 * timings as JSON, for handing to an agent or a dashboard. Made, rotated and
 * turned off here; rotating retires the old address at once. The switch adds
 * the logs, the database and the system's state, read-only.
 */

interface MetricsUrlView {
  enabled: boolean
  access: "metrics" | "full"
  path: string | null
  revealable: boolean
  createdAt: string | null
  rotatedAt: string | null
}

const KEY = ["admin", "metrics-url"] as const

async function call(method: "GET" | "POST" | "DELETE", url: string, body?: object): Promise<MetricsUrlView> {
  const response = await fetch(url, {
    method,
    credentials: "include",
    ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error ?? "Something went wrong.")
  }
  return (await response.json()) as MetricsUrlView
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })

type Action = "rotate" | "disable" | "open"
type Confirm = Action | null

const CONFIRM: Record<Action, { title: string; description: string; button: string }> = {
  rotate: {
    title: "Rotate the metrics URL?",
    description: "A new URL is made and the current one stops working straight away. Anything using it needs the new one.",
    button: "Rotate",
  },
  disable: {
    title: "Turn off the metrics URL?",
    description: "The current URL stops working straight away. You can create a new one later.",
    button: "Turn off",
  },
  open: {
    title: "Include logs and production data?",
    description:
      "Anyone with this URL can then read the server's logs and every account's data on this server: names, emails, projects and conversations. Nothing can be changed through it, and passwords, keys and tokens are left out. If you have shared the URL before, rotate it first.",
    button: "Include them",
  },
}

export function MetricsUrlCard() {
  const client = useQueryClient()
  const query = useQuery({ queryKey: KEY, queryFn: () => call("GET", "/api/admin/metrics-url") })
  // A path made while SECRET_KEY is unset is shown once, from the reply, and never again.
  const [fresh, setFresh] = React.useState<string | null>(null)
  const [revealed, setRevealed] = React.useState(false)
  const [confirm, setConfirm] = React.useState<Confirm>(null)

  const rotate = useMutation({
    mutationFn: () => call("POST", "/api/admin/metrics-url/rotate"),
    onSuccess: (view) => {
      setFresh(view.path)
      setRevealed(true)
      client.setQueryData(KEY, view)
    },
  })
  const disable = useMutation({
    mutationFn: () => call("DELETE", "/api/admin/metrics-url"),
    onSuccess: (view) => {
      setFresh(null)
      setRevealed(false)
      client.setQueryData(KEY, view)
    },
  })

  const access = useMutation({
    mutationFn: (next: MetricsUrlView["access"]) => call("POST", "/api/admin/metrics-url/access", { access: next }),
    onSuccess: (view) => client.setQueryData(KEY, view),
  })

  const view = query.data
  const path = fresh ?? view?.path ?? null
  const url = path && typeof window !== "undefined" ? `${window.location.origin}${path}` : null
  const busy = rotate.isPending || disable.isPending || access.isPending
  const error = rotate.error ?? disable.error ?? access.error ?? query.error

  return (
    <UsageCard
      title="Live metrics URL"
      description="A private address that serves this server's request, database and page-load timings as JSON. Give it to an agent to find what is slow or broken. With logs and production data off, it shows no names, projects or content."
    >
      {query.isPending ? (
        <p className="text-muted-foreground flex items-center gap-2 text-sm">
          <Loader2Icon className="size-4 animate-spin" aria-hidden /> Loading
        </p>
      ) : !view?.enabled ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-muted-foreground text-sm">Off. Nothing is served until you create one.</p>
          <Button size="sm" onClick={() => rotate.mutate()} disabled={busy}>
            {rotate.isPending && <Loader2Icon className="size-4 animate-spin" aria-hidden />}
            Create URL
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {url ? (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <code
                className="bg-muted min-w-0 flex-1 basis-64 truncate rounded-md px-3 py-2 font-mono text-[13px]"
                title={revealed ? url : undefined}
              >
                {revealed ? url : maskUrl(url)}
              </code>
              <Button
                size="icon"
                variant="outline"
                className="size-9"
                aria-label={revealed ? "Hide the metrics URL" : "Show the metrics URL"}
                aria-pressed={revealed}
                onClick={() => setRevealed((v) => !v)}
              >
                {revealed ? <EyeOffIcon className="size-4" aria-hidden /> : <EyeIcon className="size-4" aria-hidden />}
              </Button>
              <CopyButton text={url} />
            </div>
          ) : (
            <p className="text-muted-foreground text-sm">
              The URL was shown once, when it was made: this server has no SECRET_KEY to keep it readable. Rotate to get a new one.
            </p>
          )}
          {fresh && !view.revealable && (
            <p className="text-warning text-[13px]">Copy it now: without SECRET_KEY it cannot be shown again.</p>
          )}
          <div className="flex items-start justify-between gap-4 border-y py-3">
            <div className="min-w-0">
              <p id="metrics-access" className="text-sm font-medium">
                Logs and production data
              </p>
              <p id="metrics-access-about" className="text-muted-foreground text-[13px]">
                {view.access === "full"
                  ? "On. The URL also serves /logs, /errors, /data and /system, read-only. It lists how to use them."
                  : "Off. Turn on to let an agent also read logs, errors, database tables and system state."}
              </p>
            </div>
            <Switch
              checked={view.access === "full"}
              disabled={busy}
              onCheckedChange={(on) => (on ? setConfirm("open") : access.mutate("metrics"))}
              aria-labelledby="metrics-access"
              aria-describedby="metrics-access-about"
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-muted-foreground text-[12px]">
              {view.rotatedAt ? `Made ${dateFormat.format(new Date(view.rotatedAt))}. ` : ""}
              Add <code className="font-mono">?window=1h</code> for one window, or <code className="font-mono">?format=prom</code> for Prometheus text.
            </p>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => setConfirm("rotate")} disabled={busy}>
                <RotateCwIcon className="size-4" aria-hidden />
                Rotate
              </Button>
              <Button size="sm" variant="outline" onClick={() => setConfirm("disable")} disabled={busy}>
                <PowerOffIcon className="size-4" aria-hidden />
                Turn off
              </Button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="text-danger text-sm">
          {error instanceof Error ? error.message : "Something went wrong."}
        </p>
      )}

      <Dialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{confirm && CONFIRM[confirm].title}</DialogTitle>
            <DialogDescription>{confirm && CONFIRM[confirm].description}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant={confirm === "disable" ? "destructive" : "default"}
              onClick={() => {
                const action = confirm
                setConfirm(null)
                if (action === "rotate") rotate.mutate()
                else if (action === "open") access.mutate("full")
                else if (action === "disable") disable.mutate()
              }}
            >
              {confirm && CONFIRM[confirm].button}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </UsageCard>
  )
}

/** The origin and the path's shape, with the secret hidden. */
function maskUrl(url: string): string {
  return url.replace(/\/[A-Za-z0-9_-]{43}\/metric$/, (m) => `/${m.slice(1, 5)}${"•".repeat(12)}/metric`)
}

function CopyButton({ text }: { text: string }) {
  const [state, setState] = React.useState<"idle" | "copied" | "failed">("idle")
  const timer = React.useRef<ReturnType<typeof setTimeout>>(undefined)
  React.useEffect(() => () => clearTimeout(timer.current), [])

  async function copy() {
    clearTimeout(timer.current)
    try {
      await navigator.clipboard.writeText(text)
      setState("copied")
    } catch {
      // Clipboard access can be refused; the URL can still be revealed and selected.
      setState("failed")
    }
    timer.current = setTimeout(() => setState("idle"), 2000)
  }

  return (
    <span className="inline-flex items-center gap-2">
      <Button size="sm" variant="outline" className="min-h-9" onClick={() => void copy()}>
        {state === "copied" ? <CheckIcon className="size-4" aria-hidden /> : <CopyIcon className="size-4" aria-hidden />}
        Copy
      </Button>
      <span role="status" className="text-muted-foreground min-w-12 text-[12px]">
        {state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : ""}
      </span>
    </span>
  )
}
