"use client"

import type { TerminalKey } from "@/lib/terminal-keys"
import { cn } from "@/lib/utils"

const KEYS: readonly { key: TerminalKey; face: string; label: string }[] = [
  { key: "escape", face: "Esc", label: "Escape" },
  { key: "tab", face: "Tab", label: "Tab" },
  { key: "ctrl", face: "Ctrl", label: "Control, for the next key" },
  { key: "left", face: "←", label: "Left" },
  { key: "up", face: "↑", label: "Up" },
  { key: "down", face: "↓", label: "Down" },
  { key: "right", face: "→", label: "Right" },
  { key: "interrupt", face: "^C", label: "Control C" },
]

/** The keys a touch keyboard lacks and a shell needs, in a row above it. */
export function TerminalKeys({ ctrl, onPress }: { ctrl: boolean; onPress: (key: TerminalKey) => void }) {
  return (
    <div
      role="toolbar"
      aria-label="Terminal keys"
      className="no-scrollbar hidden shrink-0 gap-1 overflow-x-auto border-t px-1.5 pt-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))] pointer-coarse:flex"
    >
      {KEYS.map(({ key, face, label }) => (
        <button
          key={key}
          type="button"
          aria-label={label}
          aria-pressed={key === "ctrl" ? ctrl : undefined}
          // Focus stays in the terminal, so the keyboard does not close.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onPress(key)}
          className={cn(
            "bg-muted/60 text-foreground active:bg-muted focus-visible:ring-ring flex h-10 min-w-10 flex-1 touch-manipulation items-center justify-center rounded-md px-2 font-mono text-xs outline-none select-none focus-visible:ring-2",
            key === "ctrl" && ctrl && "bg-ucch-active-bg text-ucch-active",
          )}
        >
          {face}
        </button>
      ))}
    </div>
  )
}
