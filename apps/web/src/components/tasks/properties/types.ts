import type * as React from "react"

/** The properties a task shows as chips (New task) and rows (the panel). */
export type PropertyKey = "status" | "priority" | "workspace" | "project" | "assignee" | "labels" | "dueDate"

/** One choice in a picker. */
export interface PickerOption {
  value: string
  label: string
  icon?: React.ReactNode
  /** Quiet text on the right, e.g. a shortcut or "(me)". */
  hint?: string
  /** Shown, but cannot be picked: the reason is its tooltip and description. */
  disabledReason?: string
  /** More words search should match. */
  keywords?: string[]
  /** The heading it is listed under, e.g. a project's workspace. Options without one come first. */
  group?: string
}

export interface PropertyField {
  key: PropertyKey
  /** The field's name: "Priority". What an empty chip says. */
  name: string
  /** The letter that opens its picker when no text field has the focus. */
  shortcut: string
  /** Drawn in an empty chip or row. */
  emptyIcon: React.ReactNode
  /** What it holds, or null when nothing is set. */
  value: { icon?: React.ReactNode; label: string } | null
  /** What an empty row says, when it differs from the name: "Set workspace". */
  emptyLabel?: string
  /** Why it cannot be changed now; the control is disabled while set. */
  disabledReason?: string
  picker: {
    options: PickerOption[]
    /** The values chosen now. */
    selected: readonly string[]
    multiple?: boolean
    /** A single pick closes the picker; a multiple one toggles and stays open. */
    onSelect: (value: string) => void
    /** Offers "Create label 'xyz'" when the search matches nothing. */
    onCreate?: (query: string) => void
    createLabel?: (query: string) => string
    placeholder: string
    /** Still loading its options. */
    loading?: boolean
    /** Something below the list, e.g. a date input. Gets a way to close the picker. */
    footer?: (close: () => void) => React.ReactNode
  }
}
