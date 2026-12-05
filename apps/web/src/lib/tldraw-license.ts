/**
 * Whether tldraw will hide its editor on this page.
 *
 * tldraw checks its licence in the browser. In a production build served
 * over https from a host that is not this machine, with no key (or one it
 * does not accept), it shows the board for five seconds and then hides it:
 * the board goes blank until the page is reloaded. Over plain http, on
 * localhost, and in development it only adds a small badge. This mirrors
 * `LicenseManager.getIsDevelopment` in `@tldraw/editor` for the missing-key
 * case, so the page can say why instead of going blank.
 */
export function tldrawWillHide(
  key: string | undefined = process.env.NEXT_PUBLIC_TLDRAW_LICENSE_KEY,
  location: { protocol: string; hostname: string } = window.location,
  env: string | undefined = process.env.NODE_ENV,
): boolean {
  if (key?.trim()) return false
  if (env !== "production") return false
  if (location.protocol === "http:") return false
  const host = location.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host)) return false
  return true
}
