"use client"

import { useQuery } from "@tanstack/react-query"

import { qk } from "@/lib/query-keys"
import { fetchServerIntegrations } from "@/lib/workspace-api"

/**
 * The draw.io server an admin set under Settings → Admin → Integrations.
 *
 * `server` is null while it is being read and when none is set, so a caller
 * can tell the two apart with `loaded`: a `.drawio` file shows a skeleton
 * until then rather than flashing its XML before the diagram arrives.
 */
export function useDrawioServer(): { server: string | null; loaded: boolean } {
  const query = useQuery({
    queryKey: qk.serverIntegrations,
    queryFn: fetchServerIntegrations,
    staleTime: 5 * 60_000,
  })
  return {
    server: query.data?.settings.drawioUrl || null,
    // A failed read is treated as "none set": the file still opens, as text.
    loaded: query.isSuccess || query.isError,
  }
}
