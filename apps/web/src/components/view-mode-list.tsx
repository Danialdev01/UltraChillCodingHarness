"use client"

import { PlusIcon, Settings2Icon } from "lucide-react"

import { RunGlyph, runTone, runWord, type CommandBar } from "@/components/topbar/run-cluster"
import { Command, CommandGroup, CommandItem, CommandList, CommandShortcut } from "@/components/ui/command"
import type { ViewMode } from "@/components/files-panel"
import type { Mode } from "@/components/view-mode-toggle"
import { cn } from "@/lib/utils"

/**
 * The narrow bar's picker, in the popover `ViewModeToggle` opens: the views,
 * and on a project its commands. Its own chunk (`on-demand.tsx`), so cmdk is not part of every page's
 * first load.
 */
export function ViewModeList({
  modes,
  mode,
  onSelect,
  commands,
  onDone,
}: {
  modes: readonly Mode[]
  mode: ViewMode
  onSelect: (mode: ViewMode) => void
  commands?: CommandBar
  /** Shuts the popover once a command is picked. */
  onDone: () => void
}) {
  // Compact, but still an easy tap: the rows touch, so a near miss lands on one.
  const row = "min-h-[36px] gap-2.5 rounded-md py-1 text-[13px]"
  return (
    <Command>
      <CommandList className="max-h-[min(70dvh,32rem)]">
        <CommandGroup heading="View">
          {modes.map(({ id, label, icon: Icon }) => (
            <CommandItem key={id} value={id} data-checked={id === mode} onSelect={() => onSelect(id)} className={row}>
              <Icon className="text-muted-foreground size-4" />
              {label}
            </CommandItem>
          ))}
        </CommandGroup>
        {commands?.loaded && (
          <CommandGroup heading="Commands" className="border-border border-t">
            {commands.error && (
              <p role="alert" className="text-warning px-2 pb-1.5 text-xs leading-snug break-words">
                {commands.error}
              </p>
            )}
            {commands.runs.map((run) => (
              <CommandItem
                key={run.command.id}
                value={`command:${run.command.id}`}
                onSelect={() => {
                  onDone()
                  commands.toggle(run.command)
                }}
                className={row}
              >
                <span className={cn("grid size-4 shrink-0 place-items-center", runTone(run.state))}>
                  <RunGlyph run={run} />
                </span>
                <span className="min-w-0 truncate">{run.command.label}</span>
                {runWord(run.state) && (
                  <CommandShortcut className={cn("font-mono tracking-normal", runTone(run.state))}>
                    {run.port ? `:${run.port}` : runWord(run.state)}
                    {run.state === "running" && " · stop"}
                  </CommandShortcut>
                )}
              </CommandItem>
            ))}
            <CommandItem
              value="command-manage"
              onSelect={() => {
                onDone()
                commands.setManaging(commands.runs.length === 0 ? "add" : "edit")
              }}
              className={row}
            >
              {commands.runs.length === 0 ? <PlusIcon /> : <Settings2Icon />}
              {commands.runs.length === 0 ? "Add a command" : "Manage commands"}
            </CommandItem>
          </CommandGroup>
        )}
      </CommandList>
    </Command>
  )
}
