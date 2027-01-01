import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * A title that grows with its text, so a long one shows every line from the
 * first. A hidden copy of the text sets the height: `field-sizing` alone
 * leaves one line, scrolled to the caret, in browsers without it.
 * `className` is the text's size and weight, which both share;
 * `inputClassName` says how focus shows.
 */
export const TitleTextarea = React.forwardRef<
  HTMLTextAreaElement,
  Omit<React.ComponentProps<"textarea">, "value" | "ref"> & { value: string; inputClassName?: string }
>(function TitleTextarea({ value, className, inputClassName, ...props }, ref) {
  return (
    <div className={cn("relative", className)}>
      {/* The zero-width space keeps an empty title one line high. */}
      <div aria-hidden className="invisible wrap-break-word whitespace-pre-wrap">
        {value || props.placeholder}
        {"\u200b"}
      </div>
      <textarea
        {...props}
        ref={ref}
        data-own-text-size
        rows={1}
        value={value}
        className={cn(
          "placeholder:text-text-subtle absolute inset-0 size-full resize-none overflow-hidden bg-transparent",
          inputClassName,
        )}
      />
    </div>
  )
})
