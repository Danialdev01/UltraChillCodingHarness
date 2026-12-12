/**
 * The person's typefaces: the interface font and its size, and the
 * monospace font (Appearance -> Typography).
 *
 * A per-browser preference like the editor's font size, kept in
 * `localStorage`. What it comes to is a handful of CSS variables on <html>
 * -- the same `--app-font-*` stacks `globals.css` defines, overridden -- plus
 * the root font size, which every `rem` in the app follows. The worked-out
 * paint is stored beside the choice so `TYPOGRAPHY_SCRIPT` can put it on the
 * page before the first frame, as `THEME_SCRIPT` does for colours.
 *
 * A custom family is any font installed on this machine, named. It is
 * reduced to characters a family name has, so a stored value can never
 * break out of the declaration it is written into.
 */

export type InterfaceFontId = "default" | "system" | "custom"
export type MonoFontId = "default" | "ia-writer" | "jetbrains" | "system" | "custom"

export interface TypographySettings {
  sans: InterfaceFontId
  sansCustom: string
  /** The root font size in px; null for the browser's own (16). */
  size: number | null
  mono: MonoFontId
  monoCustom: string
}

export const DEFAULT_TYPOGRAPHY: TypographySettings = { sans: "default", sansCustom: "", size: null, mono: "default", monoCustom: "" }

const SANS_FALLBACK = 'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif'
const MONO_FALLBACK = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"

export const INTERFACE_FONTS: ReadonlyArray<{ id: InterfaceFontId; label: string }> = [
  { id: "default", label: "Inter (default)" },
  { id: "system", label: "System UI" },
  { id: "custom", label: "Custom…" },
]

export const MONO_FONTS: ReadonlyArray<{ id: MonoFontId; label: string }> = [
  { id: "default", label: "Default" },
  { id: "ia-writer", label: "iA Writer Mono" },
  { id: "jetbrains", label: "JetBrains Mono" },
  { id: "system", label: "System monospace" },
  { id: "custom", label: "Custom…" },
]

export const INTERFACE_SIZES = [12, 13, 14, 15, 16, 17, 18] as const
export const DEFAULT_INTERFACE_SIZE = 16

export const TYPOGRAPHY_STORAGE_KEY = "ucch:typography"
/** The worked-out variables, for the pre-paint script. */
export const TYPOGRAPHY_PAINT_KEY = "ucch:typography-paint"
export const TYPOGRAPHY_EVENT = "ucch:typography"

/** A family name reduced to what one may contain, or "" for nothing usable. */
export function cleanFamily(value: unknown): string {
  if (typeof value !== "string") return ""
  return value.replace(/[^\p{L}\p{N} ._-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 64)
}

/** Settings out of anything stored, every field checked. */
export function coerceTypography(value: unknown): TypographySettings {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>
  const sans = INTERFACE_FONTS.some((f) => f.id === v.sans) ? (v.sans as InterfaceFontId) : "default"
  const mono = MONO_FONTS.some((f) => f.id === v.mono) ? (v.mono as MonoFontId) : "default"
  const size = typeof v.size === "number" && (INTERFACE_SIZES as readonly number[]).includes(v.size) ? v.size : null
  return { sans, sansCustom: cleanFamily(v.sansCustom), size: size === DEFAULT_INTERFACE_SIZE ? null : size, mono, monoCustom: cleanFamily(v.monoCustom) }
}

/** The stack for the interface font, or null to keep the stylesheet's. */
export function sansStack(s: TypographySettings): string | null {
  if (s.sans === "system") return `system-ui, ${SANS_FALLBACK}`
  if (s.sans === "custom" && s.sansCustom) return `"${s.sansCustom}", ${SANS_FALLBACK}`
  return null
}

/**
 * The stack for monospace text, or null to keep the stylesheet's. A chosen
 * one also sets the code editors' (`--app-font-code`), which by default keep
 * JetBrains Mono apart from the rest.
 */
export function monoStack(s: TypographySettings): string | null {
  switch (s.mono) {
    case "ia-writer":
      return `"iA Writer Mono", var(--font-ia-writer-mono), ${MONO_FALLBACK}`
    case "jetbrains":
      return `var(--font-jetbrains-mono), ${MONO_FALLBACK}`
    case "system":
      return MONO_FALLBACK
    case "custom":
      return s.monoCustom ? `"${s.monoCustom}", ${MONO_FALLBACK}` : null
    default:
      return null
  }
}

/** What goes on <html>: CSS variables, and the root font size. */
export interface TypographyPaint {
  vars: Record<string, string>
  fontSize: string | null
}

export function typographyPaint(s: TypographySettings): TypographyPaint {
  const vars: Record<string, string> = {}
  const sans = sansStack(s)
  if (sans) {
    vars["app-font-sans"] = sans
  }
  const mono = monoStack(s)
  if (mono) {
    vars["app-font-mono"] = mono
    vars["app-font-code"] = mono
  }
  return { vars, fontSize: s.size === null ? null : `${s.size}px` }
}

const PAINTED = ["app-font-sans", "app-font-mono", "app-font-code"]

/** Puts a choice on the live page, or takes it off again for the default. */
export function applyTypography(s: TypographySettings, root?: HTMLElement): void {
  const element = root ?? globalThis.document?.documentElement
  if (!element) return
  const paint = typographyPaint(s)
  for (const name of PAINTED) {
    if (paint.vars[name]) element.style.setProperty(`--${name}`, paint.vars[name])
    else element.style.removeProperty(`--${name}`)
  }
  if (paint.fontSize) element.style.fontSize = paint.fontSize
  else element.style.removeProperty("font-size")
}

export function readTypography(): TypographySettings {
  try {
    return coerceTypography(JSON.parse(globalThis.localStorage?.getItem(TYPOGRAPHY_STORAGE_KEY) ?? "null"))
  } catch {
    return DEFAULT_TYPOGRAPHY
  }
}

/** Stores, applies and announces a choice. Returns what is now in force. */
export function writeTypography(value: TypographySettings): TypographySettings {
  const s = coerceTypography(value)
  const isDefault = JSON.stringify(s) === JSON.stringify(DEFAULT_TYPOGRAPHY)
  try {
    if (isDefault) {
      globalThis.localStorage?.removeItem(TYPOGRAPHY_STORAGE_KEY)
      globalThis.localStorage?.removeItem(TYPOGRAPHY_PAINT_KEY)
    } else {
      globalThis.localStorage?.setItem(TYPOGRAPHY_STORAGE_KEY, JSON.stringify(s))
      globalThis.localStorage?.setItem(TYPOGRAPHY_PAINT_KEY, JSON.stringify(typographyPaint(s)))
    }
  } catch {
    /* nothing to do: the choice simply is not remembered */
  }
  applyTypography(s)
  globalThis.document?.dispatchEvent(new CustomEvent(TYPOGRAPHY_EVENT, { detail: s }))
  return s
}

/** Calls `listener` when the choice changes, in this tab or another. Returns the unsubscribe. */
export function watchTypography(listener: (s: TypographySettings) => void): () => void {
  const doc = globalThis.document
  if (!doc) return () => {}
  function onLocal(e: Event) {
    listener(coerceTypography((e as CustomEvent<unknown>).detail))
  }
  function onStorage(e: StorageEvent) {
    if (e.key !== TYPOGRAPHY_STORAGE_KEY) return
    const s = readTypography()
    applyTypography(s)
    listener(s)
  }
  doc.addEventListener(TYPOGRAPHY_EVENT, onLocal)
  globalThis.addEventListener?.("storage", onStorage)
  return () => {
    doc.removeEventListener(TYPOGRAPHY_EVENT, onLocal)
    globalThis.removeEventListener?.("storage", onStorage)
  }
}

/**
 * Paints the stored typography onto <html> before the first frame. Only
 * the three font variables and a pixel font size are accepted, whatever the
 * storage holds.
 */
export const TYPOGRAPHY_SCRIPT = `(function(){try{var p=JSON.parse(localStorage.getItem(${JSON.stringify(TYPOGRAPHY_PAINT_KEY)})||"null");if(!p)return;var d=document.documentElement,v=p.vars||{},ok=${JSON.stringify(PAINTED)};for(var i=0;i<ok.length;i++){var k=ok[i];if(typeof v[k]==="string")d.style.setProperty("--"+k,v[k])}if(typeof p.fontSize==="string"&&/^\\d{2}px$/.test(p.fontSize))d.style.fontSize=p.fontSize}catch(e){}})()`
