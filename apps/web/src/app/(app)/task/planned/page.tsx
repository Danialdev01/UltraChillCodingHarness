import { Suspense } from "react";

import { TaskListSkeleton } from "@/components/page-skeletons";
import { MyTasksPage } from "@/components/tasks/tasks-pages";

/** The person's planned tasks, waiting for work to start, at /task/planned. */
export default function Page() {
  return (
    <Suspense fallback={<TaskListSkeleton />}>
      <MyTasksPage view="planned" />
    </Suspense>
  );
}
