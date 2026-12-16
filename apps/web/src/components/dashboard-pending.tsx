"use client"

import { DashboardStatsSkeleton, ProjectsTableSkeleton } from "@/components/page-skeletons"
import { ProjectsTable } from "@/components/projects-table"
import { useShell } from "@/lib/workspace-context"

/**
 * A workspace's dashboard before its route has answered: the projects the
 * shell already has, in the table the page will draw, and a skeleton only for
 * the numbers.
 */
export function DashboardPending() {
  const { projects, loading } = useShell()
  return (
    <div data-page-column="" data-page-steady="" className="flex flex-1 flex-col gap-4 p-4">
      <DashboardStatsSkeleton />
      {loading ? <ProjectsTableSkeleton /> : <ProjectsTable projects={projects} />}
    </div>
  )
}
