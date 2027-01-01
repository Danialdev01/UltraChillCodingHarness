"use client"

import * as React from "react"

import { ServerIcon } from "lucide-react"

import { HELPER, PopoverSelect } from "@/components/form-dialog"
import { OnlineDot } from "@/components/place-badge"
import { gb } from "@/components/server-picker"
import { getWorkChoices, type ServerChoice } from "@/lib/project-server"

/**
 * The server a new project starts on: the one with the most room until
 * another is picked. With one server there is nothing to choose and nothing
 * is drawn. Where a session runs is `WhereSelect`.
 */
export function ServerSelect({
  workspaceId,
  value,
  onChange,
  disabled,
  labelledBy,
  children,
}: {
  workspaceId: string
  value: string | null
  onChange: (serverId: string | null) => void
  disabled?: boolean
  labelledBy: string
  /** Drawn around the select: the label, in the dialog's own style. */
  children: (select: React.ReactNode) => React.ReactNode
}) {
  const [choices, setChoices] = React.useState<ServerChoice[]>([])
  const change = React.useRef(onChange)
  change.current = onChange

  React.useEffect(() => {
    let live = true
    setChoices([])
    change.current(null)
    getWorkChoices({ workspaceId }).then(
      ({ choices: list }) => {
        if (!live) return
        setChoices(list)
        change.current(list.length > 1 ? (list.find((c) => !c.blocked)?.id ?? null) : null)
      },
      // Not told where it could go: it goes where it always has.
      () => {},
    )
    return () => {
      live = false
    }
  }, [workspaceId])

  if (choices.length < 2) return null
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

/** Why a server cannot be chosen, or the room it has. */
export function serverNote({ blocked, capacity }: ServerChoice): string | undefined {
  return blocked ?? (capacity ? `${gb(capacity.diskFree)} disk and ${gb(capacity.memFree)} memory free` : undefined)
}
