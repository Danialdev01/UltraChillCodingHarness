/**
 * A design's HTML part, made ready for the board's sandboxed frame.
 *
 * The frame is `sandbox="allow-scripts"` with no same-origin: an opaque
 * origin that cannot read the app, its cookies or its API. That same
 * isolation means it cannot load the worktree's own images either -- the
 * file API wants the person's session. So relative references are fetched
 * here, by the page, and written into the document as data URLs; https
 * references are left for the frame to load, which a design's web fonts and
 * stock photos need. A CSP in front of everything keeps it to that: no
 * fetch, no form posts, nothing but images, styles and fonts from outside.
 */

/** What the frame may load on its own. */
export const DESIGN_HTML_CSP = [
  "default-src 'none'",
  "img-src data: blob: https:",
  "media-src data: blob: https:",
  "style-src 'unsafe-inline' https:",
  "font-src data: https:",
  "script-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com",
  "connect-src 'none'",
  "form-action 'none'",
].join("; ")

/** The most bytes of assets inlined into one part: past it the rest show broken. */
export const MAX_INLINED_BYTES = 12 * 1024 * 1024

/** `designs/spring/hero.html` + `../assets/a.png` → `designs/assets/a.png`; null when it climbs out. */
export function resolveRelative(fromFile: string, ref: string): string | null {
  const parts = fromFile.split("/").slice(0, -1)
  for (const piece of ref.split(/[?#]/, 1)[0]!.split("/")) {
    if (piece === "" || piece === ".") continue
    if (piece === "..") {
      if (parts.length === 0) return null
      parts.pop()
    } else parts.push(decodeURIComponent(piece))
  }
  return parts.join("/") || null
}

/** A reference the page should fetch for the frame: not absolute, not data, not a fragment. */
export function isLocalRef(ref: string): boolean {
  const trimmed = ref.trim()
  return trimmed !== "" && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(trimmed) && !trimmed.startsWith("/")
}

const ATTR_REF = /(\s(?:src|poster|href)\s*=\s*)(["'])([^"']*)\2/gi
const CSS_URL = /url\(\s*(["']?)([^"')]+)\1\s*\)/gi

/** Every local reference in the document, once each. */
export function localRefs(html: string): string[] {
  const found = new Set<string>()
  for (const match of html.matchAll(ATTR_REF)) {
    // An <a href> is a link, not an asset; only stylesheets and icons are worth inlining.
    if (/href/i.test(match[1]!) && !/\.(css|png|jpe?g|gif|webp|svg|avif|ico)(?:[?#]|$)/i.test(match[3]!)) continue
    if (isLocalRef(match[3]!)) found.add(match[3]!)
  }
  for (const match of html.matchAll(CSS_URL)) if (isLocalRef(match[2]!)) found.add(match[2]!)
  return [...found]
}

/**
 * The document with each local reference replaced by what `fetchAsset`
 * gave for it (a data URL), and the CSP and a base style in its head. A
 * reference that could not be fetched is left as it was, to show broken.
 */
export async function prepareDesignHtml(
  html: string,
  file: string,
  fetchAsset: (path: string) => Promise<string | null>,
): Promise<string> {
  const urls = new Map<string, string>()
  let budget = MAX_INLINED_BYTES
  for (const ref of localRefs(html)) {
    const path = resolveRelative(file, ref)
    if (!path || budget <= 0) continue
    const data = await fetchAsset(path).catch(() => null)
    if (!data) continue
    budget -= data.length
    urls.set(ref, data)
  }
  const swapped = html
    .replace(ATTR_REF, (whole, lead: string, quote: string, ref: string) =>
      urls.has(ref) ? `${lead}${quote}${urls.get(ref)}${quote}` : whole,
    )
    .replace(CSS_URL, (whole, quote: string, ref: string) => (urls.has(ref) ? `url(${quote}${urls.get(ref)}${quote})` : whole))
  const head =
    `<meta http-equiv="Content-Security-Policy" content="${DESIGN_HTML_CSP}">` +
    // The part is drawn at its node's size: no page margin, no scrollbars.
    `<style>html,body{margin:0;overflow:hidden}</style>`
  if (/<head[^>]*>/i.test(swapped)) return swapped.replace(/<head[^>]*>/i, (tag) => `${tag}${head}`)
  if (/<html[^>]*>/i.test(swapped)) return swapped.replace(/<html[^>]*>/i, (tag) => `${tag}<head>${head}</head>`)
  return `<!doctype html><html><head>${head}</head><body>${swapped}</body></html>`
}
