"use client"

import * as React from "react"
import { usePathname, useRouter, useSearchParams } from "next/navigation"

/**
 * The open tab, kept in `?tab=` so a view is a URL the way it is in
 * phpMyAdmin: a link to a table's structure opens its structure.
 *
 * Replaced rather than pushed, so the back button leaves the database
 * rather than stepping back through every tab visited on it. Anything the
 * list does not know falls back to the first tab, so a stale link still
 * lands somewhere; `renamed` carries links written under a tab's old name.
 */
export function useTab<const T extends string>(tabs: readonly { id: T }[], renamed: Readonly<Record<string, T>> = {}): [T, (tab: T) => void] {
  const pathname = usePathname()
  const router = useRouter()
  const params = useSearchParams()
  const asked = params.get("tab") ?? ""
  const wanted = renamed[asked] ?? asked
  const tab = tabs.find((t) => t.id === wanted)?.id ?? tabs[0]!.id

  const setTab = React.useCallback(
    (next: T) => {
      const search = new URLSearchParams(params.toString())
      if (next === tabs[0]!.id) search.delete("tab")
      else search.set("tab", next)
      const query = search.toString()
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false })
    },
    [params, pathname, router, tabs],
  )

  return [tab, setTab]
}
