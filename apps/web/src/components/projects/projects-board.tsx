"use client"

import * as React from "react"
import { ChevronDownIcon, PlusIcon } from "lucide-react"
import { PROJECT_STAGES, PROJECT_STAGE_LABELS, type ProjectCard, type ProjectStage } from "@ucch/protocol/plain"

import { cn } from "@/lib/utils"
import { ProjectCardView, StageLabel, type ProjectCardActions } from "./project-card"

export interface StageViewProps {
  stages: ReadonlyMap<ProjectStage, ProjectCard[]>
  actions: ProjectCardActions
  folded: ReadonlySet<ProjectStage>
  onFold: (stage: ProjectStage) => void
  /** Absent when the caller may not make projects. */
  onCreate?: (stage: ProjectStage) => void
}

/**
 * The projects as a board: a column for each stage. A card is dragged to
 * another stage or another place in its own; its menu moves it too, for a
 * keyboard or a phone.
 */
export function ProjectsBoard({
  stages,
  actions,
  folded,
  onFold,
  onCreate,
  onDrop,
}: StageViewProps & {
  /** Absent when the caller may not move them. `before`: the card it lands above, null for the foot. */
  onDrop?: (card: ProjectCard, stage: ProjectStage, before: string | null) => void
}) {
  const [dragId, setDragId] = React.useState<string | null>(null)
  const [over, setOver] = React.useState<{ stage: ProjectStage; before: string | null } | null>(null)
  const dragged = dragId ? [...stages.values()].flat().find((card) => card.id === dragId) : undefined

  function cardBelow(event: React.DragEvent): string | null {
    const cards = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-project-id]")].filter((el) => el.dataset.projectId !== dragId)
    return (
      cards.find((el) => {
        const box = el.getBoundingClientRect()
        return event.clientY < box.top + box.height / 2
      })?.dataset.projectId ?? null
    )
  }

  function end() {
    setDragId(null)
    setOver(null)
  }

  return (
    <div className="flex min-h-0 flex-1 snap-x items-stretch gap-2.5 overflow-x-auto p-4 sm:snap-none">
      {PROJECT_STAGES.map((stage) => {
        const cards = stages.get(stage) ?? []
        const open = !folded.has(stage)
        const target = over?.stage === stage ? over : null
        const marker = <div aria-hidden className="bg-ucch-active h-0.5 shrink-0 rounded-full" />
        return (
          <section
            key={stage}
            aria-label={PROJECT_STAGE_LABELS[stage]}
            className={cn(
              "bg-muted/40 flex w-[min(18rem,82vw)] min-w-[min(13rem,82vw)] flex-1 snap-start flex-col rounded-lg",
              target && "ring-ucch-active/60 ring-1",
            )}
            onDragOver={(event) => {
              if (!dragged) return
              event.preventDefault()
              event.dataTransfer.dropEffect = "move"
              const before = open ? cardBelow(event) : null
              if (target?.before !== before || !target) setOver({ stage, before })
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(null)
            }}
            onDrop={(event) => {
              event.preventDefault()
              if (dragged) onDrop?.(dragged, stage, open ? cardBelow(event) : null)
              end()
            }}
          >
            <header className="flex items-center gap-2 px-3 pt-3 pb-2">
              <h2>
                <StageLabel stage={stage} />
              </h2>
              <span className="bg-muted text-muted-foreground rounded px-1.5 text-xs leading-5 tabular-nums">{cards.length}</span>
              <span className="flex-1" />
              <button
                type="button"
                aria-expanded={open}
                aria-label={`${open ? "Fold" : "Unfold"} ${PROJECT_STAGE_LABELS[stage]}`}
                onClick={() => onFold(stage)}
                className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring grid size-7 place-items-center rounded-md outline-none focus-visible:ring-2 pointer-coarse:size-10"
              >
                <ChevronDownIcon className={cn("size-4 transition-transform duration-150", !open && "-rotate-90")} />
              </button>
            </header>
            {open && (
              <div className="flex min-h-16 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2 [scrollbar-width:thin]">
                {cards.map((card) => (
                  <React.Fragment key={card.id}>
                    {target?.before === card.id && marker}
                    <article
                      data-project-id={card.id}
                      aria-label={card.name}
                      draggable={Boolean(onDrop)}
                      onDragStart={(event) => {
                        event.dataTransfer.effectAllowed = "move"
                        event.dataTransfer.setData("text/plain", card.name)
                        setDragId(card.id)
                      }}
                      onDragEnd={end}
                      className={cn(
                        "bg-card hover:border-border-strong shrink-0 rounded-lg border transition-colors duration-150",
                        onDrop && "cursor-grab active:cursor-grabbing",
                        card.id === dragId && "bg-muted border-dashed",
                      )}
                    >
                      <ProjectCardView card={card} actions={actions} />
                    </article>
                  </React.Fragment>
                ))}
                {target && target.before === null && marker}
                {onCreate && (
                  <button
                    type="button"
                    onClick={() => onCreate(stage)}
                    aria-label={`Create a project in ${PROJECT_STAGE_LABELS[stage]}`}
                    className="text-muted-foreground hover:bg-accent/60 hover:text-foreground focus-visible:ring-ring flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium outline-none focus-visible:ring-2 pointer-coarse:h-11"
                  >
                    <PlusIcon className="size-3.5" />
                    Create
                  </button>
                )}
              </div>
            )}
          </section>
        )
      })}
    </div>
  )
}
