import { Suspense } from "react";

import { WorkspaceNoteSearch } from "@/components/knowledge/workspace-note-search";
import { KnowledgeSearchSkeleton } from "@/components/page-skeletons";
import { requireWorkspace } from "@/lib/workspace-route";

/** Search over the shared notes, at /{ws}/knowledge/search?q=. */
export default async function KnowledgeSearchPage({ params }: { params: Promise<{ workspaceHash: string }> }) {
  const { workspaceHash } = await params;
  const workspace = await requireWorkspace(workspaceHash, "/knowledge/search");
  return (
    // The query is read from the URL on the client, which needs a boundary.
    <Suspense fallback={<KnowledgeSearchSkeleton />}>
      <WorkspaceNoteSearch workspaceId={workspace.id} />
    </Suspense>
  );
}
