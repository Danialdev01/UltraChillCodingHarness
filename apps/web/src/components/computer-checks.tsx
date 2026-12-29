"use client"

import * as React from "react"
import { useMutation } from "@tanstack/react-query"
import { CheckIcon, CircleAlertIcon, CopyIcon, LaptopIcon, Loader2Icon, MinusIcon, TriangleAlertIcon } from "lucide-react"
import type { NodeCheck, NodeDoctorReport } from "@ucch/protocol"

import { InlineError } from "@/components/layout/inline-error"
import { SettingsRow, SettingsSection } from "@/components/layout/settings-section"
import { Button } from "@/components/ui/button"
import { CHECK_TITLES, reportText } from "@/lib/doctor-report"
import { desktopBridge, shellError, useDesktopSide } from "@/lib/native-client"
import { cn } from "@/lib/utils"

const LOOK: Record<NodeCheck["status"], { icon: typeof CheckIcon; tone: string; label: string }> = {
  ok: { icon: CheckIcon, tone: "text-success", label: "Good" },
  warn: { icon: TriangleAlertIcon, tone: "text-warning", label: "Warning" },
  fail: { icon: CircleAlertIcon, tone: "text-destructive", label: "Problem" },
  skip: { icon: MinusIcon, tone: "text-muted-foreground", label: "Not checked" },
}

/**
 * Settings → Account on this computer's page of UCCH Native (plan17 Phase 4):
 * the checks of `ucch-node doctor`, and a report to send to whoever runs the
 * server. In a browser, and in shells too old to run them, it is not there.
 */
export function ComputerChecks() {
  const check = useMutation({ mutationFn: () => desktopBridge()!.doctor!(), networkMode: "always" })
  const side = useDesktopSide()
  if (side !== "local" || !desktopBridge()?.doctor) return null
  return (
    <SettingsSection icon={LaptopIcon} title="This computer">
      <SettingsRow label="Connection to your server" description="Checks each step between this computer and the server: the name, the certificate, the clock, the live connection and the disk.">
        <Button size="sm" variant="outline" disabled={check.isPending} onClick={() => check.mutate()}>
          {check.isPending && <Loader2Icon className="animate-spin" />}
          {check.data ? "Check again" : "Check connection"}
        </Button>
      </SettingsRow>
      {check.error && (
        <div className="px-4 py-3">
          <InlineError>{shellError(check.error)}</InlineError>
        </div>
      )}
      {check.data && <Report report={check.data} />}
    </SettingsSection>
  )
}

function Report({ report }: { report: NodeDoctorReport }) {
  const [copied, setCopied] = React.useState(false)
  return (
    <>
      <ul className="flex flex-col gap-2.5 px-4 py-3" aria-live="polite">
        {report.checks.map((c) => {
          const { icon: Icon, tone, label } = LOOK[c.status]
          return (
            <li key={c.id} className="flex gap-2.5 text-sm">
              <Icon className={cn("mt-0.5 size-4 shrink-0", tone)} role="img" aria-label={label} />
              <div className="min-w-0">
                <p className="break-words">
                  <span className="font-medium">{CHECK_TITLES[c.id]}</span> <span className="text-muted-foreground">{c.detail}</span>
                </p>
                {c.fix && c.status !== "ok" && <p className="break-words">{c.fix}</p>}
              </div>
            </li>
          )
        })}
      </ul>
      <SettingsRow label="Report" description="Names no project, file or folder. It includes your server’s address.">
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            void navigator.clipboard?.writeText(reportText(report)).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            })
          }
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
          Copy report
        </Button>
      </SettingsRow>
    </>
  )
}
