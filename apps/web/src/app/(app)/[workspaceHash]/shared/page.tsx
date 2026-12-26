import { redirect } from "next/navigation";

import { SharedWithMePage } from "@/components/shared-with-me-page";
import { settingsPageHref } from "@/lib/sections";
import { requireWorkspace } from "@/lib/workspace-route";

/** Shared: the workspace's shared files, as a drive. */
export default async function SharedPage({ params }: { params: Promise<{ workspaceHash: string }> }) {
  const { workspaceHash } = await params;
  const workspace = await requireWorkspace(workspaceHash);
  if (workspace.kind === "skills") redirect(settingsPageHref("skills"));
  return <SharedWithMePage workspaceId={workspace.id} />;
}
