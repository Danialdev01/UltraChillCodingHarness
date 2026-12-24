"use client"

import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { CloudUploadIcon } from "lucide-react"

import { ImportToCloudDialog } from "@/components/on-demand"
import { SettingsSection } from "@/components/layout/settings-section"
import { Button } from "@/components/ui/button"
import { desktopBridge, shellError, useDesktopSide } from "@/lib/native-client"
import type { Project } from "@/lib/session"

/** On this computer's projects in UCCH Native: copies one to the person's cloud account. */
export function ImportToCloudSettings({ project }: { project: Pick<Project, "hash" | "name"> }) {
  const importer = useDesktopSide() === "local" ? desktopBridge()?.cloudImport : undefined
  const [open, setOpen] = React.useState(false)
  // Read here, so the dialog opens filled in, and an older cloud server offers nothing.
  const options = useQuery({
    queryKey: ["cloud-import-options"],
    queryFn: () => importer!.options(),
    enabled: !!importer,
    networkMode: "always",
    retry: false,
    staleTime: 30_000,
  })
  if (!importer || options.data === null) return null

  return (
    <SettingsSection
      icon={CloudUploadIcon}
      title="Import to cloud"
      description="Creates a Git repository for this project, pushes its history and opens it as a new project in your cloud account. This project stays on this computer."
      bare
    >
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" disabled={!options.data} onClick={() => setOpen(true)}>
          <CloudUploadIcon />
          Import to cloud
        </Button>
        {options.error && (
          <p role="alert" className="text-destructive text-xs">
            Your cloud account could not be reached: {shellError(options.error)}{" "}
            <button type="button" className="underline underline-offset-2" onClick={() => void options.refetch()}>
              Try again
            </button>
          </p>
        )}
      </div>
      {options.data && open && (
        <ImportToCloudDialog
          project={project}
          accounts={options.data.accounts}
          workspaces={options.data.workspaces}
          open={open}
          onOpenChange={(next) => {
            setOpen(next)
            // An account connected in the cloud meanwhile.
            if (!next) void options.refetch()
          }}
        />
      )}
    </SettingsSection>
  )
}
