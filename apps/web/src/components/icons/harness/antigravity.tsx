import { OrbitIcon } from "lucide-react"

import type { HarnessIconProps } from "./types"

/** Google Antigravity (plan11 pilot): a generic orbit glyph, not Google's mark. */
export function AntigravityMark({ size = 16, title = "Antigravity", className }: HarnessIconProps) {
  return <OrbitIcon width={size} height={size} role="img" aria-label={title} className={className}><title>{title}</title></OrbitIcon>
}
