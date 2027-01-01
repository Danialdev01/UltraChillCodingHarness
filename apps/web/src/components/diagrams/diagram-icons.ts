import { DatabaseIcon, GitForkIcon, NetworkIcon, RouteIcon, type LucideIcon } from "lucide-react"

import type { DiagramKindId } from "@/lib/sections"

export const DIAGRAM_ICONS: Record<DiagramKindId, LucideIcon> = {
  database: DatabaseIcon,
  architecture: NetworkIcon,
  "system-flow": GitForkIcon,
  "user-flow": RouteIcon,
}
