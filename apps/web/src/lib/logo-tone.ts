/**
 * Whether a logo is drawn in dark ink or light, so the tile behind it can
 * match: a dark logo on a dark tile, a light one on a light tile. Read off
 * the image's own pixels, since a logo is whatever was uploaded.
 */
export type LogoTone = "dark" | "light"

/** Pixels more see-through than this are the tile showing, not the logo. */
const MIN_ALPHA = 128

/**
 * The tone of RGBA pixel data (as `getImageData` returns it): the mean
 * perceived lightness of its opaque pixels, either side of the middle.
 * Null when nothing is opaque enough to judge.
 */
export function toneOfPixels(data: ArrayLike<number>): LogoTone | null {
  let sum = 0
  let weight = 0
  for (let i = 0; i + 3 < data.length; i += 4) {
    const alpha = data[i + 3]!
    if (alpha < MIN_ALPHA) continue
    // Rec. 601 luma: close enough to how light a colour looks.
    sum += (0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!) * alpha
    weight += alpha
  }
  if (weight === 0) return null
  return sum / weight < 128 ? "dark" : "light"
}

/** Small: the average does not need the detail, and the logo is 34px anyway. */
const SAMPLE = 32
const cache = new Map<string, Promise<LogoTone | null>>()

/** The tone of an image URL, worked out once per URL. Null if it cannot be read. */
export function logoTone(src: string): Promise<LogoTone | null> {
  let pending = cache.get(src)
  if (!pending) {
    pending = new Promise((resolve) => {
      const image = new Image()
      image.onload = () => {
        try {
          const canvas = document.createElement("canvas")
          canvas.width = SAMPLE
          canvas.height = SAMPLE
          const context = canvas.getContext("2d", { willReadFrequently: true })
          if (!context) return resolve(null)
          context.drawImage(image, 0, 0, SAMPLE, SAMPLE)
          resolve(toneOfPixels(context.getImageData(0, 0, SAMPLE, SAMPLE).data))
        } catch {
          // A tainted canvas (a cross-origin image): no say either way.
          resolve(null)
        }
      }
      image.onerror = () => resolve(null)
      image.src = src
    })
    cache.set(src, pending)
  }
  return pending
}

const transparency = new Map<string, Promise<boolean>>()

/**
 * Whether a logo has see-through parts, where a background would show: any
 * pixel short of fully opaque. False when the image cannot be read.
 */
export function logoHasTransparency(src: string): Promise<boolean> {
  let pending = transparency.get(src)
  if (!pending) {
    pending = new Promise((resolve) => {
      const image = new Image()
      image.onload = () => {
        try {
          const width = image.naturalWidth || SAMPLE
          const height = image.naturalHeight || SAMPLE
          const canvas = document.createElement("canvas")
          canvas.width = width
          canvas.height = height
          const context = canvas.getContext("2d", { willReadFrequently: true })
          if (!context) return resolve(false)
          context.drawImage(image, 0, 0)
          const data = context.getImageData(0, 0, width, height).data
          for (let i = 3; i < data.length; i += 4) if (data[i]! < 250) return resolve(true)
          resolve(false)
        } catch {
          resolve(false)
        }
      }
      image.onerror = () => resolve(false)
      image.src = src
    })
    transparency.set(src, pending)
  }
  return pending
}

/**
 * Backgrounds offered for a transparent logo, besides any colour picked by
 * hand. Brand colours the person chooses, not theme colours: a logo looks
 * the same in every theme.
 */
export const LOGO_BACKGROUNDS: readonly { label: string; value: string }[] = [
  { label: "White", value: "#ffffff" },
  { label: "Light grey", value: "#e5e7eb" },
  { label: "Charcoal", value: "#1f2937" },
  { label: "Black", value: "#000000" },
  { label: "Teal", value: "#0f766e" },
  { label: "Blue", value: "#2563eb" },
  { label: "Violet", value: "#7c3aed" },
  { label: "Rose", value: "#e11d48" },
  { label: "Amber", value: "#f59e0b" },
]

/** A colour as the server keeps it, `#rrggbb`, or null if it is not one. */
export function normaliseLogoBackground(value: string | null | undefined): string | null {
  return value && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null
}
