"use client"

import * as React from "react"
import { CheckIcon, CopyIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { copyText } from "@/lib/clipboard"

/** A value to copy: shown whole when tapped, copied with the button. */
export function CopyField({ label, value }: { label: string; value: string }) {
  const [state, setState] = React.useState<"idle" | "copied" | "failed">("idle")
  React.useEffect(() => {
    if (state !== "copied") return
    const timer = setTimeout(() => setState("idle"), 2000)
    return () => clearTimeout(timer)
  }, [state])
  return (
    <div>
      <div className="flex items-center gap-2">
        <Input readOnly aria-label={label} value={value} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label={`Copy ${label}`}
          onClick={() => void copyText(value).then((ok) => setState(ok ? "copied" : "failed"))}
        >
          {state === "copied" ? <CheckIcon /> : <CopyIcon />}
        </Button>
      </div>
      <p role="status" className={state === "failed" ? "text-destructive mt-1.5 text-xs" : "sr-only"}>
        {state === "copied" ? "Copied" : state === "failed" ? "Could not copy. Select the text and copy it yourself." : ""}
      </p>
    </div>
  )
}
