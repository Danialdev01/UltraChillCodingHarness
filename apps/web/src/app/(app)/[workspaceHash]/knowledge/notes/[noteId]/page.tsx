import { notFound } from "next/navigation";

import { WorkspaceNotesView } from "@/components/knowledge/workspace-notes-view";
import { requireWorkspace } from "@/lib/workspace-route";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One page of the workspace's shared notes, at /{ws}/knowledge/notes/{noteId}. */
export default async function WorkspaceNotePage({
  params,
}: {
  params: Promise<{ workspaceHash: string; noteId: string }>;
}) {
  const { workspaceHash, noteId } = await params;
  if (!UUID.test(noteId)) notFound();
  const workspace = await requireWorkspace(workspaceHash, `/knowledge/notes/${noteId}`);
  return (
    <WorkspaceNotesView
      workspaceId={workspace.id}
      workspaceName={workspace.name}
      noteId={noteId}
      canWrite={workspace.permissions.includes("project.write")}
    />
  );
}
