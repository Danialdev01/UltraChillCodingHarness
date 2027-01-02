"use client"

import { ChevronDownIcon, PlusIcon } from "lucide-react"
import { PROJECT_STAGES, PROJECT_STAGE_LABELS } from "@ucch/protocol/plain"

import { projectHref } from "@/lib/sections"
import { cn } from "@/lib/utils"
import { TransitionLink } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"
import { ProjectLink, ProjectLive, ProjectMenu, ProjectProgress, ProjectTasks, ProjectType, StageLabel } from "./project-card"
import type { StageViewProps } from "./projects-board"

const ICON_BUTTON =
  "text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring grid size-7 shrink-0 place-items-center rounded-md outline-none focus-visible:ring-2 pointer-coarse:size-10"

/** The projects as a list, a group for each stage. A narrow window drops the columns under the name. */
export function ProjectsList({ stages, actions, folded, onFold, onCreate }: StageViewProps) {
  const ws = useWorkspaceHash()
  return (
    <div className="@container flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-4">
      {PROJECT_STAGES.map((stage) => {
        const cards = stages.get(stage) ?? []
        const open = !folded.has(stage)
        return (
          <section key={stage} aria-label={PROJECT_STAGE_LABELS[stage]} className="bg-muted/40 shrink-0 rounded-lg p-1">
            <header className="flex h-9 items-center gap-2 pr-1 pl-0.5">
              <button
                type="button"
                aria-expanded={open}
                aria-label={`${open ? "Fold" : "Unfold"} ${PROJECT_STAGE_LABELS[stage]}`}
                onClick={() => onFold(stage)}
                className={ICON_BUTTON}
              >
                <ChevronDownIcon className={cn("size-4 transition-transform duration-150", !open && "-rotate-90")} />
              </button>
              <h2>
                <StageLabel stage={stage} />
              </h2>
              <span className="bg-muted text-muted-foreground rounded px-1.5 text-xs leading-5 tabular-nums">{cards.length}</span>
              <span className="flex-1" />
              {onCreate && (
                <button type="button" aria-label={`Create a project in ${PROJECT_STAGE_LABELS[stage]}`} onClick={() => onCreate(stage)} className={ICON_BUTTON}>
                  <PlusIcon className="size-4" />
                </button>
              )}
            </header>
            {open && cards.length > 0 && (
              <ul className="bg-card mt-1 divide-y overflow-hidden rounded-lg border">
                {cards.map((card) => (
                  <li
                    key={card.id}
                    className="hover:bg-accent/40 grid min-h-11 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-1.5 pr-1.5 pl-3 @3xl:grid-cols-[minmax(0,1.3fr)_minmax(0,0.9fr)_minmax(0,1.6fr)_10rem_minmax(0,8rem)_auto]"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <TransitionLink
                        href={projectHref(ws, "project", card.hash)}
                        className="focus-visible:ring-ring min-w-0 truncate rounded-sm text-sm font-medium outline-none hover:underline focus-visible:ring-2"
                      >
                        {card.name}
                      </TransitionLink>
                      <ProjectLive card={card} />
                    </div>
                    <ProjectMenu card={card} actions={actions} className="@3xl:order-last" />
                    <ProjectType type={card.type} className={cn(!card.type && "hidden", "col-span-full @3xl:col-span-1 @3xl:col-start-2")} />
                    <p
                      className={cn(!card.goal && !card.description && "hidden", "col-span-full truncate text-xs @3xl:col-span-1 @3xl:col-start-3", !card.goal && "text-muted-foreground")}
                      title={card.goal || card.description}
                    >
                      {card.goal || card.description}
                    </p>
                    <div className={cn(!card.tasks.total && "hidden", "col-span-full flex items-center gap-3 @3xl:col-span-1 @3xl:col-start-4")}>
                      <ProjectTasks tasks={card.tasks} />
                      <ProjectProgress tasks={card.tasks} className="w-12" />
                    </div>
                    <div className={cn(!card.link && "hidden", "col-span-full flex min-w-0 @3xl:col-span-1 @3xl:col-start-5")}>
                      <ProjectLink link={card.link} />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )
      })}
    </div>
  )
}
