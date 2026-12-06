"use client"

import * as React from "react"
import { PlusIcon } from "lucide-react"

import { ListRowsSkeleton } from "@/components/page-skeletons"
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { groupOptions } from "./group-options"
import type { PropertyField } from "./types"

/**
 * A property's picker: a popover anchored to its chip or row, with a search
 * box that has the focus and a list ↑ ↓ Enter can walk (cmdk, as a
 * combobox over a listbox). Esc closes it and gives the focus back to the
 * trigger.
 */
export function PropertyPicker({
  field,
  open,
  onOpenChange,
  trigger,
  align = "start",
}: {
  field: PropertyField
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The chip or row the popover hangs from. */
  trigger: React.ReactElement
  align?: "start" | "end"
}) {
  const { picker } = field
  const [query, setQuery] = React.useState("")
  React.useEffect(() => {
    if (!open) setQuery("")
  }, [open])

  const close = () => onOpenChange(false)
  const search = query.trim()
  const exact = picker.options.some((o) => o.label.toLowerCase() === search.toLowerCase())
  const canCreate = !!picker.onCreate && search.length > 0 && !exact

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger render={trigger} />
      <PopoverContent align={align} className="w-64 p-0" aria-label={`${field.name} options`}>
        <Command loop>
          <CommandInput
            autoFocus
            value={query}
            onValueChange={setQuery}
            placeholder={picker.placeholder}
            aria-label={picker.placeholder}
          />
          <CommandList className="max-h-72">
            {picker.loading ? (
              <ListRowsSkeleton rows={4} />
            ) : (
              !canCreate && <CommandEmpty className="text-muted-foreground py-4 text-xs">Nothing matches.</CommandEmpty>
            )}
            {!picker.loading &&
              groupOptions(picker.options).map(({ heading, options }, index, groups) => (
                <CommandGroup key={heading ?? ""} heading={heading}>
                  {options.map((option) => {
                    const checked = picker.selected.includes(option.value)
                    return (
                      <CommandItem
                        key={option.value || "none"}
                        value={`${option.label} ${option.value}`}
                        keywords={[...(option.keywords ?? []), ...(option.group ? [option.group] : [])]}
                        disabled={!!option.disabledReason}
                        title={option.disabledReason}
                        data-checked={checked}
                        aria-checked={checked}
                        onSelect={() => {
                          picker.onSelect(option.value)
                          if (!picker.multiple) close()
                        }}
                        className="h-8 gap-2 text-[13px]"
                      >
                        {option.icon}
                        <span className="min-w-0 flex-1 truncate">{option.label}</span>
                        {option.disabledReason ? (
                          <span className="text-muted-foreground shrink-0 truncate text-2xs">{option.disabledReason}</span>
                        ) : (
                          option.hint && <span className="text-muted-foreground shrink-0 truncate text-2xs">{option.hint}</span>
                        )}
                      </CommandItem>
                    )
                  })}
                  {index === groups.length - 1 && canCreate && (
                    <CommandItem
                      value={`__create__ ${search}`}
                      forceMount
                      onSelect={() => {
                        picker.onCreate!(search)
                        setQuery("")
                      }}
                      className="h-8 gap-2 text-[13px]"
                    >
                      <PlusIcon className="text-muted-foreground size-3.5" />
                      <span className="min-w-0 flex-1 truncate">
                        {picker.createLabel ? picker.createLabel(search) : `Create “${search}”`}
                      </span>
                    </CommandItem>
                  )}
                </CommandGroup>
              ))}
          </CommandList>
          {picker.footer && <div className="border-t p-2">{picker.footer(close)}</div>}
        </Command>
      </PopoverContent>
    </Popover>
  )
}

