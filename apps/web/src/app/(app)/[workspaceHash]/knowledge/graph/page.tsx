import { WorkspaceNoteGraph } from "@/components/knowledge/workspace-note-graph";
import { requireWorkspace } from "@/lib/workspace-route";

/** The shared notes as a graph of pages and links, at /{ws}/knowledge/graph. */
export default async function KnowledgeGraphPage({ params }: { params: Promise<{ workspaceHash: string }> }) {
  const { workspaceHash } = await params;
  const workspace = await requireWorkspace(workspaceHash, "/knowledge/graph");
  return <WorkspaceNoteGraph workspaceId={workspace.id} />;
}
