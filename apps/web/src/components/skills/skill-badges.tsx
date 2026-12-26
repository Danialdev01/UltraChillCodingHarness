import { CircleCheckIcon, Loader2Icon, ShieldAlertIcon, ShieldCheckIcon } from "lucide-react"
import type { SkillAuditStatus } from "@ucch/protocol/plain"

import { Badge } from "@/components/ui/badge"

/** Where a skill's audit stands: only Checked and Approved reach a session. */
export function AuditBadge({ status }: { status: SkillAuditStatus }) {
  switch (status) {
    case "pending":
      return (
        <Badge tone="neutral">
          <Loader2Icon className="animate-spin" />
          Checking
        </Badge>
      )
    case "flagged":
      return (
        <Badge tone="warning">
          <ShieldAlertIcon />
          Flagged
        </Badge>
      )
    case "approved":
      return (
        <Badge tone="success">
          <CircleCheckIcon />
          Approved by you
        </Badge>
      )
    case "passed":
      return (
        <Badge tone="success">
          <ShieldCheckIcon />
          Checked
        </Badge>
      )
  }
}
