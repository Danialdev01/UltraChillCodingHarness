/** The keys of the row under a terminal on a touch screen. */
export type TerminalKey = "escape" | "tab" | "ctrl" | "left" | "up" | "down" | "right" | "interrupt"

const ARROWS = { up: "A", down: "B", right: "C", left: "D" } as const

/**
 * What a key sends to the shell. Arrows have two forms: programs that draw
 * the whole screen (vim, less) ask for the `application` one.
 */
export function keySequence(
  key: Exclude<TerminalKey, "ctrl">,
  { application, ctrl }: { application: boolean; ctrl: boolean },
): string {
  if (key === "escape") return "\x1b"
  if (key === "tab") return "\t"
  if (key === "interrupt") return "\x03"
  if (ctrl) return `\x1b[1;5${ARROWS[key]}`
  return `\x1b${application ? "O" : "["}${ARROWS[key]}`
}

/** The character Ctrl makes of a typed one; anything Ctrl means nothing to comes back as it was. */
export function controlOf(input: string): string {
  if (input.length !== 1) return input
  if (input === " ") return "\x00"
  if (input === "?") return "\x7f"
  const code = input.toUpperCase().charCodeAt(0)
  return code >= 0x40 && code <= 0x5f ? String.fromCharCode(code - 0x40) : input
}
