"use client"

import * as React from "react"
import { TriangleAlertIcon } from "lucide-react"

import { tldrawWillHide } from "@/lib/tldraw-license"

/**
 * Says why a tldraw board is about to go blank: this build has no tldraw
 * licence key, and tldraw hides its editor a few seconds after it opens on a
 * production site. Drawn over the board, outside tldraw, so it stays when
 * the board goes.
 */
export function TldrawLicenseNotice() {
  // Read after mount: the server render has no location.
  const [hide, setHide] = React.useState(false)
  React.useEffect(() => setHide(tldrawWillHide()), [])
  if (!hide) return null
  return (
    <div
      role="status"
      className="bg-popover text-popover-foreground border-border pointer-events-auto absolute bottom-3 left-1/2 z-[400] flex max-w-md -translate-x-1/2 items-start gap-2 rounded-lg border p-3 text-xs shadow-md"
    >
      <TriangleAlertIcon className="text-destructive mt-0.5 size-4 shrink-0" />
      <p>
        This server was built without a tldraw licence key, so tldraw hides this board a few seconds after it opens. Your work is
        saved; reload to see it again. To fix it, set <span className="font-mono">NEXT_PUBLIC_TLDRAW_LICENSE_KEY</span> when building
        the app.
      </p>
    </div>
  )
}
