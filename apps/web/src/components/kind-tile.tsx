import { OpenRouterMark } from "@/components/brand-marks"
import type { ModelKeyKind } from "@/lib/model-keys"
import { cn } from "@/lib/utils"

/** A kind's tile: OpenRouter's own mark, AnonRouter's initials. */
export function KindTile({ kind, className }: { kind: ModelKeyKind; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "bg-background text-foreground flex size-8 shrink-0 items-center justify-center rounded-md border",
        className,
      )}
    >
      {kind === "openrouter" ? (
        <OpenRouterMark className="size-4" />
      ) : (
        <span className="text-[11px] font-semibold tracking-tight">AR</span>
      )}
    </span>
  )
}
