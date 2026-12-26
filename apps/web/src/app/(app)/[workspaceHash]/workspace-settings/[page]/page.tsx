import { notFound, redirect } from "next/navigation";

import { EmptyState } from "@/components/layout/empty-state";
import { PageContainer } from "@/components/layout/page-container";
import { WorkspaceSettingsPage } from "@/components/workspace-settings-page";
import { adminPageHref, isWorkspaceSettingsPageId, settingsPageHref } from "@/lib/sections";
import { getBootstrap, getSession } from "@/lib/session";
import { requireWorkspace } from "@/lib/workspace-route";

/** One page of Workspace Settings, at /{ws}/workspace-settings/{page}. */
export default async function Page({ params }: { params: Promise<{ workspaceHash: string; page: string }> }) {
  const { workspaceHash, page } = await params;
  // Server resources moved to Admin → Usage; old links follow it.
  if (page === "resources") redirect(adminPageHref("usage"));
  if (!isWorkspaceSettingsPageId(page)) notFound();

  const [active, session, bootstrap] = await Promise.all([requireWorkspace(workspaceHash), getSession(), getBootstrap()]);
  if (active.kind === "skills") redirect(settingsPageHref("skills"));
  // Workspace settings are a server admin's: anyone else is not shown them.
  if (!bootstrap?.me.isServerAdmin) notFound();

  return (
    <PageContainer width={page === "members" ? "wide" : "prose"}>
        {active ? (
          <WorkspaceSettingsPage
            page={page}
            workspace={active}
            currentUserId={session?.userId ?? ""}
          />
        ) : (
          <EmptyState framed title="There is no workspace to configure yet." />
        )}
    </PageContainer>
  );
}
