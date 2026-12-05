import { Suspense } from "react";

import { TaskListSkeleton } from "@/components/page-skeletons";
import { MyTasksPage } from "@/components/tasks/tasks-pages";

/** The person's Inbox: ideas to plan, at /task. */
export default function Page() {
  return (
    <Suspense fallback={<TaskListSkeleton />}>
      <MyTasksPage view="inbox" />
    </Suspense>
  );
}
