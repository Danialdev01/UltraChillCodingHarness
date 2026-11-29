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
