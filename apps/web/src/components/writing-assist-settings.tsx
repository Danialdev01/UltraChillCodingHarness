"use client"

import * as React from "react"
import { SpellCheckIcon } from "lucide-react"

import { SettingsRow, SettingsSection } from "@/components/layout/settings-section"
import { Switch } from "@/components/ui/switch"
import {
  DEFAULT_WRITING_ASSIST,
  readWritingAssist,
  watchWritingAssist,
  writeWritingAssist,
  type WritingAssistSettings as Settings,
} from "@/lib/writing-assist-settings"

const ROWS: { id: keyof Settings; label: string; description: string }[] = [
  {
    id: "grammar",
    label: "Grammar check",
    description:
      "Underlines mistakes in red; click one to fix it. English is checked in your browser. The session's AI then rechecks new sentences, Malay included, using your plan or key.",
  },
  {
    id: "nextWord",
    label: "Next word",
    description: "Suggests the next word from your past prompts, kept in this browser. Tab adds it. No AI is used.",
  },
  {
    id: "nextPrompt",
    label: "Next prompt",
    description: "Suggests what to ask next when a turn ends. Tab uses it. One small AI call per turn, on your plan or key.",
  },
]

/** The project chat's writing help, a switch each. Per browser. */
export function WritingAssistSettings() {
  const [value, setValue] = React.useState(DEFAULT_WRITING_ASSIST)

  React.useEffect(() => {
    setValue(readWritingAssist())
    return watchWritingAssist(setValue)
  }, [])

  return (
    <SettingsSection
      icon={SpellCheckIcon}
      title="Writing help"
      description="Suggestions while you type in a project chat. Applies to this browser only."
      bare
    >
      <div className="mt-4 flex flex-col gap-4">
        {ROWS.map(({ id, label, description }) => (
          <SettingsRow key={id} htmlFor={`writing-${id}`} label={label} description={description}>
            <Switch
              id={`writing-${id}`}
              checked={value[id]}
              onCheckedChange={(on) => {
                const next = { ...value, [id]: on }
                setValue(next)
                writeWritingAssist(next)
              }}
            />
          </SettingsRow>
        ))}
      </div>
    </SettingsSection>
  )
}
