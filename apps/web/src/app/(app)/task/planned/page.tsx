import { Suspense } from "react";

import { TasksSkeleton } from "@/components/page-skeletons";
import { MyTasksPage } from "@/components/tasks/tasks-pages";

/**
 * The person's tasks past the Inbox, as a board -- Planned, In progress,
 * In review, Done -- at /task/planned.
 */
export default function Page() {
  return (
    <Suspense fallback={<TasksSkeleton />}>
      <MyTasksPage view="planned" />
    </Suspense>
  );
}
