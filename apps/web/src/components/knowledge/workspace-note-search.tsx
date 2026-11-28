"use client"

import * as React from "react"
import { usePathname, useSearchParams } from "next/navigation"
import { HashIcon, SearchIcon } from "lucide-react"
import { highlightTerms, parseNoteQuery } from "@ucch/protocol/plain"

import { KnowledgeNav } from "@/components/knowledge/knowledge-nav"
import { ListRowsSkeleton } from "@/components/page-skeletons"
import { Input } from "@/components/ui/input"
import { titleOrUntitled } from "@/lib/note-tree"
import { workspaceNoteHref } from "@/lib/sections"
import { TransitionLink } from "@/lib/view-transitions"
import { useWorkspaceHash } from "@/lib/workspace-context"
import { useWorkspaceNoteSearch, useWorkspaceNoteTags } from "@/lib/workspace-notes"

/**
 * /{ws}/knowledge/search: Obsidian-style search over the shared notes.
 * Words match as prefixes, `"phrases"` exactly, `-word` excludes, and
 * `tag:#x`, `path:Folder/Sub` and `title:` narrow. The query lives in the
 * URL (`?q=`), so a search can be shared.
 */
export function WorkspaceNoteSearch({ workspaceId }: { workspaceId: string }) {
  const ws = useWorkspaceHash()
  const pathname = usePathname()
  const initial = useSearchParams().get("q") ?? ""
  const [input, setInput] = React.useState(initial)
  const [query, setQuery] = React.useState(initial)
  const results = useWorkspaceNoteSearch(workspaceId, query)
  const tags = useWorkspaceNoteTags(workspaceId)
  const terms = React.useMemo(() => highlightTerms(parseNoteQuery(query)), [query])

  // Typing settles before asking, and the URL follows without a navigation per key.
  React.useEffect(() => {
    const timer = setTimeout(() => {
      setQuery(input.trim())
      const url = input.trim() ? `${pathname}?q=${encodeURIComponent(input.trim())}` : pathname
      window.history.replaceState(window.history.state, "", url)
    }, 200)
    return () => clearTimeout(timer)
  }, [input, pathname])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <KnowledgeNav />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-6">
          <div className="relative">
            <SearchIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
            <Input
              autoFocus
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder='Search the notes: words, "a phrase", -exclude, tag:#finance, path:Company'
              aria-label="Search the notes"
              className="h-10 pl-9"
            />
          </div>

          {tags.data && tags.data.length > 0 && (
            <div className="flex flex-wrap gap-1.5" aria-label="Tags">
              {tags.data.slice(0, 40).map(({ tag, count }) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => setInput(`tag:#${tag}`)}
                  className="ucch-note-tag focus-visible:ring-ring flex items-center gap-1 text-xs outline-none focus-visible:ring-2"
                >
                  <HashIcon className="size-3" aria-hidden />
                  {tag}
                  <span className="font-normal tabular-nums">{count}</span>
                </button>
              ))}
            </div>
          )}

          {!query ? (
            <p className="text-muted-foreground text-sm">
              Search every page in the workspace notes. Press ⌘P on a page to jump to another by title.
            </p>
          ) : results.isPending ? (
            <ListRowsSkeleton rows={4} />
          ) : results.isError ? (
            <p className="text-destructive text-sm">{results.error.message}</p>
          ) : results.data.length === 0 ? (
            <p className="text-muted-foreground text-sm">No page matches “{query}”.</p>
          ) : (
            <ul className="flex flex-col gap-1" aria-label="Results">
              <li className="text-muted-foreground px-2 text-xs tabular-nums">
                {results.data.length === 50 ? "50+" : results.data.length}{" "}
                {results.data.length === 1 ? "page" : "pages"}
              </li>
              {results.data.map((hit) => (
                <li key={hit.id}>
                  <TransitionLink
                    href={workspaceNoteHref(ws, hit.id)}
                    className="hover:bg-muted focus-visible:ring-ring block rounded-md px-2 py-2 outline-none focus-visible:ring-2"
                  >
                    <span className="block truncate text-sm font-medium">
                      {hit.icon ? `${hit.icon} ` : ""}
                      <Highlighted text={titleOrUntitled(hit.title)} terms={terms} />
                    </span>
                    {hit.snippet && (
                      <span className="text-muted-foreground line-clamp-2 text-xs">
                        <Highlighted text={hit.snippet} terms={terms} />
                      </span>
                    )}
                  </TransitionLink>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  )
}

/** `text` with every occurrence of the terms marked, case-insensitively. */
export function Highlighted({ text, terms }: { text: string; terms: readonly string[] }) {
  const parts = React.useMemo(() => splitByTerms(text, terms), [text, terms])
  return (
    <>
      {parts.map((part, i) =>
        part.hit ? (
          <mark key={i} className="bg-primary/15 text-foreground rounded-sm">
            {part.text}
          </mark>
        ) : (
          <React.Fragment key={i}>{part.text}</React.Fragment>
        ),
      )}
    </>
  )
}

export function splitByTerms(text: string, terms: readonly string[]): { text: string; hit: boolean }[] {
  const clean = terms.map((t) => t.trim()).filter(Boolean)
  if (!clean.length) return [{ text, hit: false }]
  const pattern = new RegExp(`(${clean.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi")
  return text
    .split(pattern)
    .filter((part) => part !== "")
    .map((part) => ({ text: part, hit: clean.some((t) => t.toLowerCase() === part.toLowerCase()) }))
}
