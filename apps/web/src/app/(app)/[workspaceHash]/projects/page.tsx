import { redirect } from "next/navigation";

import { ProjectsPage } from "@/components/projects/projects-page";
import { settingsPageHref } from "@/lib/sections";
import { requireWorkspace } from "@/lib/workspace-route";

/** Projects: the workspace's projects by stage, as a board or a list. */
export default async function Page({ params }: { params: Promise<{ workspaceHash: string }> }) {
  const { workspaceHash } = await params;
  const workspace = await requireWorkspace(workspaceHash);
  if (workspace.kind === "skills") redirect(settingsPageHref("skills"));
  // Quick sessions are not projects.
  if (workspace.kind === "session") redirect(`/${workspaceHash}`);
  return <ProjectsPage workspaceId={workspace.id} />;
}
