"use client"

import { useMutation, useQuery } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { nativeProjects, openRemote } from "@/lib/connect-api"

export function NativeProjects() {
  const { data, error } = useQuery({
    queryKey: ["native-projects"],
    queryFn: nativeProjects,
    refetchInterval: 15_000,
    retry: false,
  })
  const open = useMutation({ mutationFn: openRemote })
  if (error) return <p role="alert" className="text-destructive p-4 text-sm">Could not check Native projects. {error.message}</p>
  const projects = data?.projects.filter((project) => project.remoteControl)
  if (!projects?.length) return null
  return (
    <section className="border-t p-4">
      <h3 className="mb-2 text-sm font-medium">Remote Native projects</h3>
      <ul className="divide-y">
        {projects.map((project) => (
          <li key={project.device.id + project.projectId} className="flex items-center justify-between gap-3 py-2 text-sm">
            <div className="min-w-0">
              <p className="truncate font-medium">{project.name}</p>
              <p className="text-muted-foreground truncate text-xs">On {project.device.name}</p>
            </div>
            {project.device.online ? (
              <Button size="sm" variant="outline" disabled={open.isPending} onClick={() => open.mutate(project)}
                aria-label={`Open ${project.name} on ${project.device.name}`}>Online · Open</Button>
            ) : <span className="text-muted-foreground shrink-0 text-xs">Offline · Unavailable</span>}
          </li>
        ))}
      </ul>
      {open.error && <p className="text-destructive text-sm" role="alert">{open.error.message}</p>}
    </section>
  )
}
