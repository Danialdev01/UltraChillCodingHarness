import { notFound, redirect } from "next/navigation";

import { EmptyState } from "@/components/layout/empty-state";
import { PageContainer } from "@/components/layout/page-container";
import { WorkspaceSettingsPage } from "@/components/workspace-settings-page";
import { isWorkspaceSettingsPageId, settingsPageHref } from "@/lib/sections";
import { getBootstrap, getSession, listProjects } from "@/lib/session";
import { requireWorkspace } from "@/lib/workspace-route";

/** One page of Workspace Settings, at /{ws}/workspace-settings/{page}. */
export default async function Page({ params }: { params: Promise<{ workspaceHash: string; page: string }> }) {
  const { workspaceHash, page } = await params;
  // Server resources moved to Settings → Admin → Usage; old links follow it.
  if (page === "resources") redirect(settingsPageHref("usage"));
  if (!isWorkspaceSettingsPageId(page)) notFound();

  const [active, session, bootstrap] = await Promise.all([requireWorkspace(workspaceHash), getSession(), getBootstrap()]);
  // Workspace settings are a server admin's: anyone else is not shown them.
  if (!bootstrap?.me.isServerAdmin) notFound();
  // Only the Harness page signs in from a terminal, which needs a project to publish on.
  const projects = active && page === "harness" ? await listProjects(active.id) : [];

  return (
    <PageContainer width={page === "members" ? "wide" : "prose"}>
        {active ? (
          <WorkspaceSettingsPage
            page={page}
            workspace={active}
            currentUserId={session?.userId ?? ""}
            projects={projects.map((p) => ({ id: p.id, name: p.name }))}
          />
        ) : (
          <EmptyState framed title="There is no workspace to configure yet." />
        )}
    </PageContainer>
  );
}
