import { Suspense } from "react";
import { redirect } from "next/navigation";

import { DashboardStats, QuotaCard } from "@/components/dashboard-stats";
import { DashboardStatsSkeleton, StatCardSkeleton } from "@/components/page-skeletons";
import { ProjectsTable } from "@/components/projects-table";
import { settingsPageHref } from "@/lib/sections";
import {
  getOpenRouterQuota,
  getWorkspaceStats,
  listProjects,
} from "@/lib/session";
import { requireWorkspace } from "@/lib/workspace-route";

/**
 * A workspace's own address, `/{ws}`: the workspace at a glance: the four numbers, then the projects behind them.
 *
 * The stats stream in on their own: they are summed over the workspace's
 * turns, while the projects usually come from the bootstrap the shell has
 * already fetched, so the table never waits for the numbers.
 */
export default async function DashboardPage({ params }: { params: Promise<{ workspaceHash: string }> }) {
  const { workspaceHash } = await params;
  // Also where an old `/{projectHash}` bookmark lands, and is sent on from.
  const active = await requireWorkspace(workspaceHash);
  if (active.kind === "skills") redirect(settingsPageHref("skills"));
  // Start both reads after access is checked. React.cache shares these promises
  // with the streaming components below, where any rejection still surfaces.
  // Observe early failures even if the table fails or the quota card is omitted.
  void getWorkspaceStats(active.id).catch(() => {});
  void getOpenRouterQuota().catch(() => {});
  const projects = await listProjects(active.id);

  return (
    <div data-page-column="" data-page-steady="" className="flex flex-1 flex-col gap-4 p-4">
      <Suspense fallback={<DashboardStatsSkeleton />}>
        <WorkspaceStats workspaceId={active.id} />
      </Suspense>
      <ProjectsTable projects={projects} />
    </div>
  );
}

async function WorkspaceStats({ workspaceId }: { workspaceId: string }) {
  return (
    <DashboardStats
      stats={await getWorkspaceStats(workspaceId)}
      quotaCard={
        <Suspense fallback={<StatCardSkeleton />}>
          <OpenRouterQuotaCard />
        </Suspense>
      }
    />
  );
}

/**
 * The quota is the account's, and asked of OpenRouter itself, which can take
 * seconds: streamed on its own so the dashboard never waits for it.
 */
async function OpenRouterQuotaCard() {
  return <QuotaCard quota={await getOpenRouterQuota()} />;
}
