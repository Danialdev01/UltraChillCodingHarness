import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { DockerContainerAction, DockerContainersView } from "@ucch/protocol"

/**
 * Docker containers on the host (the server's `docker-routes.ts`): all of
 * them on Admin → Servers, one project's in the session sidebar. Polled: a
 * container's memory and uptime are what the page is for.
 */

async function json<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    credentials: "include",
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string }
    throw new Error(body.error ?? "Something went wrong.")
  }
  return (await response.json()) as T
}

export const dockerKeys = {
  all: ["docker"] as const,
  server: () => [...dockerKeys.all, "server"] as const,
  project: (hash: string, threadId: string | null) => [...dockerKeys.all, "project", hash, threadId] as const,
  logs: (id: string) => [...dockerKeys.all, "logs", id] as const,
}

export function useServerContainers(enabled = true) {
  return useQuery({
    queryKey: dockerKeys.server(),
    queryFn: () => json<DockerContainersView>("/api/server/docker/containers"),
    refetchInterval: 10_000,
    enabled,
  })
}

export function useProjectContainers(hash: string, threadId: string | null) {
  return useQuery({
    queryKey: dockerKeys.project(hash, threadId),
    queryFn: () =>
      json<DockerContainersView>(`/api/projects/${encodeURIComponent(hash)}/docker/containers${threadId ? `?thread=${encodeURIComponent(threadId)}` : ""}`),
    refetchInterval: 15_000,
    // Not connected is an answer that will not change while the page is open.
    refetchIntervalInBackground: false,
  })
}

export function useContainerLogs(id: string | null, tail = 200) {
  return useQuery({
    queryKey: id ? [...dockerKeys.logs(id), tail] : [...dockerKeys.all, "logs", "none"],
    queryFn: () => json<{ logs: string }>(`/api/server/docker/containers/${encodeURIComponent(id!)}/logs?tail=${tail}`),
    enabled: Boolean(id),
  })
}

export function useContainerAction() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ id, action }: { id: string; action: DockerContainerAction }) =>
      json<{ ok: true }>(`/api/server/docker/containers/${encodeURIComponent(id)}/${action}`, { method: "POST", body: "{}" }),
    onSettled: () => client.invalidateQueries({ queryKey: dockerKeys.all }),
  })
}

/** "3h 12m", "4d 2h", "45s": how long a container has been up. */
export function formatUptime(startedAt: string | null, now = Date.now()): string {
  if (!startedAt) return "—"
  const s = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m`
  const d = Math.floor(h / 24)
  return `${d}d ${h % 24}h`
}

/** Re-renders every `ms`, so uptimes tick between polls. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(timer)
  }, [ms])
  return now
}
