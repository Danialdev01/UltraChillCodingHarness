import { Suspense } from "react";

import { TasksSkeleton } from "@/components/page-skeletons";
import { MyTasksPage } from "@/components/tasks/tasks-pages";

/** The person's tasks under way, as a board, at /task/ongoing. */
export default function Page() {
  return (
    <Suspense fallback={<TasksSkeleton />}>
      <MyTasksPage view="ongoing" />
    </Suspense>
  );
}
