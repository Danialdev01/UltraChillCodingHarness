"use client"

import * as React from "react"
import { CheckIcon, Loader2Icon, TriangleAlertIcon } from "lucide-react"

import { subscribeUploads, uploadsServerSnapshot, uploadsSnapshot } from "@/lib/upload-progress"
import { cn } from "@/lib/utils"

/**
 * A small card at the bottom right while files upload -- dropped or picked in
 * the chat, the file tree or Resources: one bar for the whole batch, and the
 * file being sent. It stays a moment after the last one finishes, then goes.
 */
export function UploadProgress() {
  const entries = React.useSyncExternalStore(subscribeUploads, uploadsSnapshot, uploadsServerSnapshot)
  if (entries.length === 0) return null

  const total = entries.reduce((sum, entry) => sum + entry.total, 0)
  const loaded = entries.reduce((sum, entry) => sum + Math.min(entry.loaded, entry.total), 0)
  const uploading = entries.filter((entry) => entry.status === "uploading")
  const failed = entries.filter((entry) => entry.status === "failed").length
  const done = entries.length - uploading.length
  const percent = total > 0 ? Math.round((loaded / total) * 100) : uploading.length ? 0 : 100
  const current = uploading[0]

  const title = uploading.length
    ? entries.length === 1
      ? `Uploading ${current!.name}`
      : `Uploading ${done + 1} of ${entries.length} files`
    : failed
      ? `${failed} of ${entries.length} ${entries.length === 1 ? "upload" : "uploads"} failed`
      : entries.length === 1
        ? `Uploaded ${entries[0]!.name}`
        : `Uploaded ${entries.length} files`

  return (
    <div
      role="status"
      aria-live="polite"
      className="bg-popover text-popover-foreground fixed right-4 bottom-4 z-50 flex w-64 flex-col gap-1.5 rounded-lg border px-3 py-2 text-xs shadow-lg"
    >
      <div className="flex min-w-0 items-center gap-2">
        {uploading.length ? (
          <Loader2Icon className="text-muted-foreground size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
        ) : failed ? (
          <TriangleAlertIcon className="text-destructive size-3.5 shrink-0" />
        ) : (
          <CheckIcon className="size-3.5 shrink-0 text-success" />
        )}
        <span className="min-w-0 flex-1 truncate" title={title}>
          {title}
        </span>
        <span className="text-muted-foreground shrink-0 tabular-nums">{percent}%</span>
      </div>
      <progress
        value={percent}
        max={100}
        aria-label="Upload progress"
        className={cn(
          "bg-muted h-1.5 w-full appearance-none overflow-clip rounded-full border-0",
          "[&::-webkit-progress-bar]:bg-transparent",
          "[&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:transition-[inline-size] [&::-webkit-progress-value]:duration-300",
          "[&::-moz-progress-bar]:rounded-full",
          failed && !uploading.length
            ? "[&::-webkit-progress-value]:bg-destructive [&::-moz-progress-bar]:bg-destructive"
            : "[&::-webkit-progress-value]:bg-primary [&::-moz-progress-bar]:bg-primary",
        )}
      />
      {uploading.length > 0 && entries.length > 1 && (
        <span className="text-muted-foreground truncate" title={current!.name}>
          {current!.name}
        </span>
      )}
    </div>
  )
}
