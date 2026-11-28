"use client"

import { usePathname } from "next/navigation"
import { FileTextIcon, LibraryBigIcon, NetworkIcon, SearchIcon, type LucideIcon } from "lucide-react"

import { knowledgePageHref, knowledgePageOf, workspaceNoteHref } from "@/lib/sections"
import { cn } from "@/lib/utils"
import { TransitionLink } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"

type Page = ReturnType<typeof knowledgePageOf>

const PAGES: { id: Page; label: string; icon: LucideIcon }[] = [
  { id: "notes", label: "Notes", icon: FileTextIcon },
  { id: "graph", label: "Graph", icon: NetworkIcon },
  { id: "search", label: "Search", icon: SearchIcon },
  { id: "bases", label: "Knowledge bases", icon: LibraryBigIcon },
]

/**
 * The Knowledge section's pages, as a tab strip over each of them: the
 * shared notes, their graph, a search over them, and the knowledge bases.
 * Links rather than state, so every page has its own URL to share.
 */
export function KnowledgeNav({ className }: { className?: string }) {
  const ws = useWorkspaceHash()
  const current = knowledgePageOf(usePathname())
  return (
    <nav aria-label="Knowledge" className={cn("flex h-11 shrink-0 items-center gap-1 border-b px-3", className)}>
      {PAGES.map((page) => {
        const active = page.id === current
        return (
          <TransitionLink
            key={page.id}
            href={page.id === "notes" ? workspaceNoteHref(ws, null) : knowledgePageHref(ws, page.id)}
            aria-current={active ? "page" : undefined}
            className={cn(
              "focus-visible:ring-ring flex h-8 items-center gap-1.5 rounded-md px-2.5 text-sm outline-none focus-visible:ring-2",
              active
                ? "bg-muted text-foreground font-medium"
                : "text-muted-foreground hover:text-foreground hover:bg-muted/60",
            )}
          >
            <page.icon className="size-4" aria-hidden />
            {page.label}
          </TransitionLink>
        )
      })}
    </nav>
  )
}
