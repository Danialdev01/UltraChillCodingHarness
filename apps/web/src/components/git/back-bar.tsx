"use client"

import { ChevronLeftIcon } from "lucide-react"

/**
 * The way back from a diff, a commit or a pull request to the list it was
 * picked from. Only on a phone, where the two do not fit side by side.
 */
export function BackBar({ label, onBack }: { label: string; onBack(): void }) {
  return (
    <div className="flex shrink-0 border-b md:hidden">
      <button
        type="button"
        onClick={onBack}
        aria-label={`Back to ${label}`}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring flex h-11 min-w-0 flex-1 items-center gap-1 px-2 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset"
      >
        <ChevronLeftIcon className="size-4 shrink-0" />
        <span className="truncate">{label}</span>
      </button>
    </div>
  )
}
