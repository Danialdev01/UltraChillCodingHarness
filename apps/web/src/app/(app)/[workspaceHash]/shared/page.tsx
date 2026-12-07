import { SharedWithMePage } from "@/components/shared-with-me-page";
import { requireWorkspace } from "@/lib/workspace-route";

/** Shared: the workspace's shared files, as a drive. */
export default async function SharedPage({ params }: { params: Promise<{ workspaceHash: string }> }) {
  const { workspaceHash } = await params;
  const workspace = await requireWorkspace(workspaceHash);
  return <SharedWithMePage workspaceId={workspace.id} />;
}
