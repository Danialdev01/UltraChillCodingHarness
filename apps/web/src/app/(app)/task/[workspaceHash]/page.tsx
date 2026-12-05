import { Suspense } from "react";
import { notFound } from "next/navigation";

import { TaskListSkeleton } from "@/components/page-skeletons";
import { WorkspaceTasksPage } from "@/components/tasks/tasks-pages";
import { HASH } from "@/lib/sections";

/** One workspace's tasks, everyone's, at /task/{workspaceHash}. */
export default async function Page({ params }: { params: Promise<{ workspaceHash: string }> }) {
  const { workspaceHash } = await params;
  if (!HASH.test(workspaceHash)) notFound();
  return (
    <Suspense fallback={<TaskListSkeleton />}>
      <WorkspaceTasksPage workspaceHash={workspaceHash} />
    </Suspense>
  );
}
