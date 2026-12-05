"use client"

import dynamic from "next/dynamic"

import { Skeleton } from "@/components/ui/skeleton"
import type { TaskPlanEditorProps } from "./task-plan-editor-impl"

export type { TaskPlanEditorHandle } from "./task-plan-editor-impl"

/**
 * The plan editor, loaded on the client only: Tiptap is a good share of
 * the notes page's JavaScript and has nothing to render on the server.
 * The lines stand in until it arrives.
 */
export const TaskPlanEditor = dynamic<TaskPlanEditorProps & { ref?: React.Ref<import("./task-plan-editor-impl").TaskPlanEditorHandle> }>(
  () => import("./task-plan-editor-impl").then((m) => m.TaskPlanEditorImpl),
  {
    ssr: false,
    loading: () => (
      <div className="grid gap-2 py-1" aria-hidden>
        <Skeleton className="h-4 w-11/12" />
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    ),
  },
)
