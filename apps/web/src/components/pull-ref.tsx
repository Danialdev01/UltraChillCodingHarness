"use client"

import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ExternalLinkIcon, GitPullRequestClosedIcon, Loader2Icon } from "lucide-react"

import { PullStateBadge } from "@/components/git/pull-state"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import type { ProjectTarget } from "@/lib/project-target"
import { splitPullRefs } from "@/lib/pull-mention"
import { fetchPull, pullNoun, setPullState } from "@/lib/pulls-api"
import { qk } from "@/lib/query-keys"
import { relativeTime } from "@/lib/stats-format"

/** The project whose pull requests a `#123` in the chat means. Absent: plain text. */
const PullRefsContext = React.createContext<{ target: ProjectTarget; projectHash: string } | null>(null)

export function PullRefsProvider({
  target,
  projectHash,
  children,
}: {
  target: ProjectTarget
  projectHash: string
  children: React.ReactNode
}) {
  const value = React.useMemo(() => ({ target, projectHash }), [target, projectHash])
  return <PullRefsContext.Provider value={value}>{children}</PullRefsContext.Provider>
}

export const usePullRefs = () => React.useContext(PullRefsContext)

/** Plain text with each `#123` drawn as a reference to that pull request. */
export function PullRefText({ text }: { text: string }) {
  const refs = usePullRefs()
  if (!refs || !text.includes("#")) return <>{text}</>
  return (
    <>
      {splitPullRefs(text).map((part, i) =>
        typeof part === "string" ? <React.Fragment key={i}>{part}</React.Fragment> : <PullRef key={i} number={part.number} />,
      )}
    </>
  )
}

/**
 * `#123`, and on hover what it is: its title, whether it is open, closed or
 * merged, its branches, and a Close button while it is open. Read only once
 * hovered, and shared with the Git view's cache.
 */
export function PullRef({ number }: { number: number }) {
  const refs = usePullRefs()
  const [open, setOpen] = React.useState(false)
  if (!refs) return <>#{number}</>
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        openOnHover
        delay={200}
        closeDelay={150}
        nativeButton={false}
        render={<span role="button" tabIndex={0} data-testid="pull-ref" />}
        className="text-ucch-active cursor-pointer font-medium underline decoration-dotted underline-offset-2"
      >
        #{number}
      </PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={6} className="w-80 p-3" aria-label={`Pull request #${number}`}>
        {open && <PullCard number={number} target={refs.target} projectHash={refs.projectHash} />}
      </PopoverContent>
    </Popover>
  )
}

function PullCard({ number, target, projectHash }: { number: number; target: ProjectTarget; projectHash: string }) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: qk.pulls.one(projectHash, number),
    queryFn: () => fetchPull(target, number),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const [closing, setClosing] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  if (query.isPending) {
    return (
      <div className="flex flex-col gap-2" aria-busy>
        <div className="bg-muted h-4 w-3/4 animate-pulse rounded" />
        <div className="bg-muted h-3 w-1/2 animate-pulse rounded" />
      </div>
    )
  }
  if (query.error || !query.data) {
    return <p className="text-muted-foreground text-xs">{query.error instanceof Error ? query.error.message : `#${number} could not be read.`}</p>
  }
  const pull = query.data
  return (
    <div className="flex flex-col gap-2" data-testid="pull-card">
      <p className="text-sm leading-snug font-medium">
        {pull.title} <span className="text-muted-foreground font-normal">#{pull.number}</span>
      </p>
      <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <PullStateBadge state={pull.state} draft={pull.draft} />
        {pull.author && <span>{pull.author}</span>}
        {pull.updatedAt && <span>updated {relativeTime(pull.updatedAt)}</span>}
      </div>
      <p className="text-muted-foreground truncate font-mono text-xs">
        {pull.head} → {pull.base} · {pull.files.length} {pull.files.length === 1 ? "file" : "files"}
      </p>
      {error && (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
      <div className="flex gap-1.5">
        {pull.state === "open" && (
          <Button
            variant="outline"
            size="xs"
            disabled={closing}
            data-testid="pull-card-close"
            onClick={async () => {
              setClosing(true)
              setError(null)
              try {
                const fresh = await setPullState(target, number, "closed")
                queryClient.setQueryData(qk.pulls.one(projectHash, number), fresh)
                await queryClient.invalidateQueries({ queryKey: qk.pulls.all(projectHash) })
              } catch (caught) {
                setError(caught instanceof Error ? caught.message : `Could not close the ${pullNoun(null)}.`)
              } finally {
                setClosing(false)
              }
            }}
          >
            {closing ? <Loader2Icon className="animate-spin" /> : <GitPullRequestClosedIcon />}
            Close
          </Button>
        )}
        {pull.url && (
          <Button variant="ghost" size="xs" nativeButton={false} render={<a href={pull.url} target="_blank" rel="noreferrer" />}>
            <ExternalLinkIcon />
            Open on host
          </Button>
        )}
      </div>
    </div>
  )
}
