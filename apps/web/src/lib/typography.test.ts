import { describe, expect, it } from "vitest"

import { DEFAULT_TYPOGRAPHY, cleanFamily, coerceTypography, typographyPaint } from "./typography"

describe("typography", () => {
  it("paints nothing for the defaults", () => {
    expect(typographyPaint(DEFAULT_TYPOGRAPHY)).toEqual({ vars: {}, fontSize: null })
  })

  it("sets the interface stack and root size, and a chosen mono for the editors too", () => {
    const paint = typographyPaint({ ...DEFAULT_TYPOGRAPHY, sans: "custom", sansCustom: "Geist", size: 14, mono: "jetbrains" })
    expect(paint.fontSize).toBe("14px")
    expect(paint.vars["app-font-sans"]).toMatch(/^"Geist", /)
    expect(paint.vars["app-font-mono"]).toContain("--font-jetbrains-mono")
    expect(paint.vars["app-font-code"]).toBe(paint.vars["app-font-mono"])
  })

  it("keeps a custom family to the characters a name has", () => {
    expect(cleanFamily('Fira Code"; } body { color: red')).toBe("Fira Code body color red")
    expect(cleanFamily("  Noto   Sans  ")).toBe("Noto Sans")
    expect(cleanFamily(42)).toBe("")
  })

  it("coerces stored junk back to something valid", () => {
    expect(coerceTypography({ sans: "comic", size: 99, mono: "custom", monoCustom: "x;y" })).toEqual({
      ...DEFAULT_TYPOGRAPHY,
      mono: "custom",
      monoCustom: "xy",
    })
    expect(coerceTypography({ size: 16 }).size).toBeNull()
    // A custom choice with no name falls back to the stylesheet's stack.
    expect(typographyPaint(coerceTypography({ sans: "custom", sansCustom: "" })).vars).toEqual({})
  })
})
