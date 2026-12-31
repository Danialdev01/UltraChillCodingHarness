"use client"

import * as React from "react"

import { GaugeIcon, ServerIcon } from "lucide-react"
import { AUTO_SERVER } from "@ucch/protocol/plain"

import { HELPER, PopoverSelect } from "@/components/form-dialog"
import { OnlineDot } from "@/components/place-badge"
import { gb, ServerCard } from "@/components/server-picker"
import { getWorkChoices, type ServerChoice } from "@/lib/project-server"
import { cn } from "@/lib/utils"

/**
 * Where one project or session runs. A project starts on the server with the
 * most room, a session on its project's. With one server there is nothing to
 * choose and nothing is drawn. `null` is where it goes by itself: the only
 * server, or for a session its project's. A session can also be left to
 * UCCH (`AUTO_SERVER`): it picks when the session starts, not when this opens.
 */
export function ServerSelect({
  of,
  prefer,
  value,
  onChange,
  disabled,
  labelledBy,
  children,
}: {
  of: { workspaceId: string } | { projectId: string }
  prefer: "best" | "current"
  value: string | null
  onChange: (serverId: string | null) => void
  disabled?: boolean
  /** Draws one select, named by this element, in place of the cards. */
  labelledBy?: string
  /** Drawn around the choices: the label, in the dialog's own style. */
  children: (choices: React.ReactNode) => React.ReactNode
}) {
  const key = "workspaceId" in of ? of.workspaceId : of.projectId
  const kind = "workspaceId" in of ? "project" : "session"
  const [choices, setChoices] = React.useState<ServerChoice[]>([])
  const [home, setHome] = React.useState<string | null>(null)
  const change = React.useRef(onChange)
  change.current = onChange

  React.useEffect(() => {
    let live = true
    setChoices([])
    change.current(null)
    getWorkChoices(kind === "project" ? { workspaceId: key } : { projectId: key }).then(
      ({ current, choices: list }) => {
        if (!live) return
        setChoices(list)
        const best = list.find((c) => !c.blocked)?.id ?? null
        setHome(current)
        change.current(list.length > 1 && prefer === "best" ? best : null)
      },
      // Not told where it could go: it goes where it always has.
      () => {},
    )
    return () => {
      live = false
    }
  }, [kind, key, prefer])

  if (choices.length < 2) return null
  if (labelledBy) {
    const chosen = choices.find((choice) => choice.id === value)
    return children(
      <>
        <PopoverSelect
          value={value ?? ""}
          options={choices.map((choice) => ({
            value: choice.id,
            label: choice.name,
            note: serverNote(choice),
            disabled: Boolean(choice.blocked),
            mark: (
              <>
                <OnlineDot online={choice.online} className="size-2" />
                <ServerIcon className="size-3.5 shrink-0 text-(--fd-text-muted)" aria-hidden />
              </>
            ),
          }))}
          onChange={onChange}
          placeholder="Choose a server"
          disabled={disabled}
          labelledBy={labelledBy}
        />
        {chosen?.availability === "intermittent" && <p className={HELPER}>This computer may be off; work on it waits while it is.</p>}
      </>,
    )
  }
  return children(
    <div className="flex max-h-56 flex-col gap-1.5 overflow-y-auto">
      {prefer === "current" && choices.some((c) => !c.blocked && c.id !== home) && (
        <label
          className={cn(
            "relative flex cursor-pointer flex-col gap-0.5 rounded-lg border p-2.5",
            value === AUTO_SERVER ? "border-(--fd-accent) bg-(--fd-hover)" : "border-(--fd-border) hover:border-(--fd-border-hover)",
          )}
        >
          <span className="flex items-center gap-2">
            <input type="radio" name={`${kind}-server`} className="sr-only" checked={value === AUTO_SERVER} disabled={disabled} onChange={() => onChange(AUTO_SERVER)} />
            <GaugeIcon className="text-muted-foreground size-3.5" aria-hidden />
            <span className="text-[13px] font-medium text-(--fd-text)">Automatic</span>
          </span>
          <span className="text-muted-foreground text-[11.5px]">The server with the most room when the session starts.</span>
        </label>
      )}
      {choices.map((choice) => (
        <ServerCard key={choice.id} name={`${kind}-server`} choice={choice} selected={choice.id === (value ?? (prefer === "current" ? home : null))} onSelect={() => !disabled && onChange(prefer === "current" && choice.id === home ? null : choice.id)} />
      ))}
    </div>,
  )
}

/** Why a server cannot be chosen, or the room it has. */
function serverNote({ blocked, capacity }: ServerChoice): string | undefined {
  return blocked ?? (capacity ? `${gb(capacity.diskFree)} disk and ${gb(capacity.memFree)} memory free` : undefined)
}
