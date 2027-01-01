"use client"

import type { DatabaseConnectionSummary } from "@ucch/protocol"

import { ConnectionSettingsForm } from "@/components/database/connection-settings-dialog"
import { ActionNote, TabPage, useAction } from "@/components/database/parts"

/** How this app reaches the server; nothing here changes the server itself. */
export function SettingsTab({ connection }: { connection: DatabaseConnectionSummary }) {
  const saved = useAction()
  return (
    <TabPage title="Connection settings" note="How this server is reached. Changes are tested against it before they are kept.">
      <div className="max-w-lg">
        <ConnectionSettingsForm key={connection.id} connection={connection} onSaved={() => void saved.run(async () => "Saved.")} />
      </div>
      <ActionNote of={saved} />
    </TabPage>
  )
}
