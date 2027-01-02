"use client"

import * as React from "react"
import {
  ArchiveIcon,
  ArrowRightIcon,
  BriefcaseBusinessIcon,
  CircleDashedIcon,
  CirclePlayIcon,
  CrownIcon,
  EllipsisIcon,
  FolderIcon,
  LinkIcon,
  ListChecksIcon,
  MessageCircleQuestionIcon,
  PencilIcon,
  RocketIcon,
  Settings2Icon,
  SquarePenIcon,
  Trash2Icon,
  WrenchIcon,
} from "lucide-react"
import { PROJECT_STAGES, PROJECT_STAGE_LABELS, type ProjectCard, type ProjectStage } from "@ucch/protocol/plain"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { projectHref } from "@/lib/sections"
import { cn } from "@/lib/utils"
import { TransitionLink } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"

const STAGES: Record<ProjectStage, { icon: React.ComponentType<{ className?: string }>; tone: string; mark: string }> = {
  plan: { icon: CircleDashedIcon, tone: "border-border-strong", mark: "text-muted-foreground" },
  ongoing: { icon: CirclePlayIcon, tone: "border-ucch-active/50 bg-ucch-active-bg", mark: "text-ucch-active" },
  production: { icon: RocketIcon, tone: "border-success/50 bg-success-soft", mark: "text-success" },
  maintenance: { icon: WrenchIcon, tone: "border-warning/50 bg-warning-soft", mark: "text-warning" },
  archive: { icon: ArchiveIcon, tone: "border-border-strong", mark: "text-muted-foreground" },
}

/** A stage's name, in its colour. */
export function StageLabel({ stage }: { stage: ProjectStage }) {
  const { icon: Icon, tone, mark } = STAGES[stage]
  return (
    <span className={cn("inline-flex h-6 items-center gap-1.5 rounded-md border px-1.5 text-xs font-semibold whitespace-nowrap", tone)}>
      <Icon className={cn("size-3.5", mark)} />
      {PROJECT_STAGE_LABELS[stage]}
    </span>
  )
}

/** What can be done with a project from its card. Absent for what the caller may not do. */
export interface ProjectCardActions {
  openOrchestrator?: (card: ProjectCard) => void
  newSession?: (card: ProjectCard) => void
  edit?: (card: ProjectCard) => void
  move?: (card: ProjectCard, stage: ProjectStage) => void
  manage: (card: ProjectCard) => void
  remove?: (card: ProjectCard) => void
}

export function ProjectMenu({ card, actions, className }: { card: ProjectCard; actions: ProjectCardActions; className?: string }) {
  const ws = useWorkspaceHash()
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`Options for ${card.name}`}
        className={cn(
          "text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring grid size-7 shrink-0 place-items-center rounded-md outline-none focus-visible:ring-2 pointer-coarse:size-10",
          className,
        )}
      >
        <EllipsisIcon className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuItem render={<TransitionLink href={projectHref(ws, "project", card.hash)} />}>
          <ArrowRightIcon />
          Open
        </DropdownMenuItem>
        {actions.openOrchestrator && card.location !== "native" && (
          <DropdownMenuItem onClick={() => actions.openOrchestrator!(card)}>
            <CrownIcon />
            Open Orchestrator
          </DropdownMenuItem>
        )}
        {actions.newSession && (
          <DropdownMenuItem onClick={() => actions.newSession!(card)}>
            <SquarePenIcon />
            New session
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        {actions.edit && (
          <DropdownMenuItem onClick={() => actions.edit!(card)}>
            <PencilIcon />
            Edit details
          </DropdownMenuItem>
        )}
        {actions.move && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <CirclePlayIcon />
              Move to stage
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-40">
              {PROJECT_STAGES.map((stage) => {
                const { icon: Icon, mark } = STAGES[stage]
                return (
                  <DropdownMenuItem key={stage} disabled={stage === card.stage} onClick={() => actions.move!(card, stage)}>
                    <Icon className={mark} />
                    {PROJECT_STAGE_LABELS[stage]}
                  </DropdownMenuItem>
                )
              })}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        <DropdownMenuItem onClick={() => actions.manage(card)}>
          <Settings2Icon />
          Manage
        </DropdownMenuItem>
        {actions.remove && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={() => actions.remove!(card)}>
              <Trash2Icon />
              Delete project
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Whose project it is: a folder for your own, a briefcase for a client's or a company's. */
export function ProjectType({ type, className }: { type: string | null; className?: string }) {
  if (!type) return null
  const Icon = type.toLowerCase() === "personal" ? FolderIcon : BriefcaseBusinessIcon
  return (
    <span className={cn("text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs", className)}>
      <Icon className="size-3.5 shrink-0" />
      <span className="truncate">{type}</span>
    </span>
  )
}

export function ProjectLink({ link }: { link: ProjectCard["link"] }) {
  if (!link) return null
  return (
    <a
      href={link.url}
      target="_blank"
      rel="noopener noreferrer"
      className="bg-muted text-muted-foreground hover:text-foreground focus-visible:ring-ring inline-flex h-5.5 max-w-full items-center gap-1 rounded-md px-1.5 text-[11px] outline-none focus-visible:ring-2"
    >
      <LinkIcon className="size-3 shrink-0" />
      <span className="truncate">{link.label || new URL(link.url).host}</span>
    </a>
  )
}

/** The project's tasks: how many are done, of how many. */
export function ProjectTasks({ tasks }: { tasks: ProjectCard["tasks"] }) {
  if (!tasks.total) return null
  return (
    <span className="text-muted-foreground flex shrink-0 items-center gap-1 text-xs tabular-nums" title={`${tasks.done} of ${tasks.total} tasks done`}>
      <ListChecksIcon className="size-3.5" />
      {tasks.done}/{tasks.total}
    </span>
  )
}

export function ProjectProgress({ tasks, className }: { tasks: ProjectCard["tasks"]; className?: string }) {
  if (!tasks.total) return null
  return (
    <span
      role="progressbar"
      aria-label="Tasks done"
      aria-valuemin={0}
      aria-valuemax={tasks.total}
      aria-valuenow={tasks.done}
      className={cn("bg-muted block h-1 overflow-hidden rounded-full", className)}
    >
      <span className="bg-success block h-full rounded-full" style={{ width: `${(tasks.done / tasks.total) * 100}%` }} />
    </span>
  )
}

/** What its sessions are doing now; nothing when nothing is. */
export function ProjectLive({ card }: { card: ProjectCard }) {
  if (!card.running && !card.waiting) return null
  return (
    <span className="flex shrink-0 items-center gap-2.5 text-xs">
      {card.waiting > 0 && (
        <span className="text-warning flex items-center gap-1" title="Sessions waiting for you">
          <MessageCircleQuestionIcon className="size-3.5" />
          {card.waiting} waiting
        </span>
      )}
      {card.running > 0 && (
        <span className="text-ucch-active flex items-center gap-1.5" title="Sessions at work">
          <span className="bg-ucch-active size-1.5 rounded-full motion-safe:animate-pulse" aria-hidden />
          {card.running} running
        </span>
      )}
    </span>
  )
}

/** A project on the board. The card is dragged; its name is the way in. */
export function ProjectCardView({ card, actions }: { card: ProjectCard; actions: ProjectCardActions }) {
  const ws = useWorkspaceHash()
  const foot = card.type || card.tasks.total > 0
  return (
    <div className="flex flex-col gap-2 p-3">
      <div className="-mr-1 flex items-start gap-1">
        <TransitionLink
          href={projectHref(ws, "project", card.hash)}
          draggable={false}
          className="focus-visible:ring-ring min-w-0 flex-1 rounded-sm pt-0.5 text-sm leading-snug font-semibold break-words outline-none hover:underline focus-visible:ring-2"
        >
          {card.name}
        </TransitionLink>
        <ProjectMenu card={card} actions={actions} className="-mt-0.5" />
      </div>
      {card.description && <p className="text-muted-foreground -mt-1 line-clamp-3 text-xs leading-relaxed break-words">{card.description}</p>}
      {card.goal && <p className="text-xs leading-relaxed break-words">{card.goal}</p>}
      {card.link && (
        <div className="flex min-w-0">
          <ProjectLink link={card.link} />
        </div>
      )}
      <ProjectLive card={card} />
      {foot && (
        <div className="flex items-center justify-between gap-2">
          <ProjectType type={card.type} />
          <span className="flex-1" />
          <ProjectTasks tasks={card.tasks} />
        </div>
      )}
      <ProjectProgress tasks={card.tasks} />
    </div>
  )
}
