import { WorkspaceNotesView } from "@/components/knowledge/workspace-notes-view";
import { requireWorkspace } from "@/lib/workspace-route";

/**
 * The Knowledge section, at /{ws}/knowledge: the workspace's shared notes,
 * opened on their root page. The tree and the page are fetched on the
 * client, so the section paints as soon as the workspace is known.
 */
export default async function KnowledgePage({ params }: { params: Promise<{ workspaceHash: string }> }) {
  const { workspaceHash } = await params;
  const workspace = await requireWorkspace(workspaceHash, "/knowledge");
  return (
    <WorkspaceNotesView
      workspaceId={workspace.id}
      workspaceName={workspace.name}
      noteId={null}
      canWrite={workspace.permissions.includes("project.write")}
    />
  );
}
