"use client"

import { CloudIcon } from "lucide-react"

import { SettingsRow, SettingsSection } from "@/components/layout/settings-section"
import { Button } from "@/components/ui/button"
import { desktopBridge, useDesktopSide } from "@/lib/native-client"

/** A setting that belongs to the cloud account. On this computer's page of UCCH Native it is changed there, not here. */
export function CloudSetting({ title, path, children }: { title: string; path: string; children: React.ReactNode }) {
  if (useDesktopSide() !== "local") return children
  return (
    <SettingsSection icon={CloudIcon} title={title}>
      <SettingsRow label="Set in your cloud account" description="Changes there also apply to the projects on this computer.">
        <Button size="sm" variant="outline" onClick={() => void desktopBridge()?.openAccount?.(path)}>
          Open in the cloud
        </Button>
      </SettingsRow>
    </SettingsSection>
  )
}
