/**
 * A User-Agent string as a person would name the device: "Firefox on
 * Linux", "Safari on iPhone". Deliberately small -- it only has to tell a
 * person's own few browsers apart, not identify every engine there is.
 */
export type DeviceKind = "desktop" | "mobile" | "tablet" | "unknown"

export function describeUserAgent(ua: string | null | undefined): {
  browser: string
  os: string
  kind: DeviceKind
  label: string
} {
  if (!ua) return { browser: "Unknown browser", os: "", kind: "unknown", label: "Unknown device" }

  // Order matters: Edge and Opera say "Chrome", Chrome says "Safari".
  const browser =
    /Edg(e|A|iOS)?\//.test(ua) ? "Edge"
    : /OPR\/|Opera/.test(ua) ? "Opera"
    : /SamsungBrowser\//.test(ua) ? "Samsung Internet"
    : /Firefox\/|FxiOS\//.test(ua) ? "Firefox"
    : /Chrome\/|CriOS\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari"
    : /curl\//.test(ua) ? "curl"
    : "Unknown browser"

  const os =
    /iPad/.test(ua) ? "iPad"
    : /iPhone|iPod/.test(ua) ? "iPhone"
    : /Android/.test(ua) ? "Android"
    : /CrOS/.test(ua) ? "ChromeOS"
    : /Windows/.test(ua) ? "Windows"
    : /Mac OS X|Macintosh/.test(ua) ? "macOS"
    : /Linux/.test(ua) ? "Linux"
    : ""

  const kind: DeviceKind =
    os === "iPad" || (os === "Android" && !/Mobile/.test(ua)) ? "tablet"
    : os === "iPhone" || os === "Android" ? "mobile"
    : os ? "desktop"
    : "unknown"

  return { browser, os, kind, label: os ? `${browser} on ${os}` : browser }
}
