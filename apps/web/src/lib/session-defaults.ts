"use client"

import { useQuery } from "@tanstack/react-query"
import type { ProviderId } from "@ucch/protocol"

import { bareModelId } from "@/lib/model-keys"
import { qk } from "@/lib/query-keys"
import { fetchHarnessSettings } from "@/lib/workspace-api"

/** What a workspace's new sessions open on; null for each part it leaves to the person. */
export interface SessionDefaults {
  provider: ProviderId | null
  model: string | null
}

const NONE: SessionDefaults = { provider: null, model: null }

/**
 * The workspace's default harness and model for new sessions (Workspace
 * Settings -> General). Every member may read it; it is empty until it has
 * loaded, or when the workspace sets none.
 */
export function useWorkspaceSessionDefaults(workspaceId: string | null | undefined): SessionDefaults {
  const { data } = useQuery({
    queryKey: qk.workspaceSettings(workspaceId ?? ""),
    queryFn: () => fetchHarnessSettings(workspaceId!),
    enabled: Boolean(workspaceId),
    staleTime: 60_000,
    retry: false,
  })
  const section = data?.agent.newSessions
  return section ? { provider: section.provider ?? null, model: section.model ?? null } : NONE
}

/**
 * The model the workspace names, as one of `models` offers it, or null.
 *
 * A Custom model is chosen as a bare OpenRouter id, and the composer lists
 * each model under the key that bills it (`@key/model`): the exact id wins,
 * else the first listing of the same model under any key.
 */
export function defaultModelAmong(model: string | null, models: readonly { id: string }[]): string | null {
  if (!model) return null
  if (models.some((m) => m.id === model)) return model
  const bare = bareModelId(model)
  return models.find((m) => bareModelId(m.id) === bare)?.id ?? null
}
