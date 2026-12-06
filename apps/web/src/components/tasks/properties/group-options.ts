import type { PickerOption } from "./types"

/**
 * The options under their headings, in the order the headings first appear;
 * those without a heading first. Always at least one group, for Create.
 */
export function groupOptions(options: readonly PickerOption[]): { heading?: string; options: PickerOption[] }[] {
  const groups: { heading?: string; options: PickerOption[] }[] = [{ options: [] }]
  for (const option of options) {
    let group = groups.find((g) => g.heading === option.group)
    if (!group) groups.push((group = { heading: option.group, options: [] }))
    group.options.push(option)
  }
  return groups[0]!.options.length === 0 && groups.length > 1 ? groups.slice(1) : groups
}
