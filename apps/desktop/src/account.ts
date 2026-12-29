/**
 * What the account window (main.ts `showAccount`) may do. It shows the main
 * server, a remote site, so it stays on that origin; GitHub's sign-in pages
 * are the one exception, because their callback must return to this window's
 * cookies.
 */

const GITHUB_SIGN_IN = /^\/(?:login|session|sessions)(?:\/|$)/;

export function accountNavigation(url: string, origin: string): "here" | "browser" | "nowhere" {
  const target = URL.parse(url);
  if (!target || target.username || target.password) return "nowhere";
  if (target.origin === origin) return "here";
  if (target.origin === "https://github.com" && GITHUB_SIGN_IN.test(target.pathname)) return "here";
  return target.protocol === "https:" || target.protocol === "http:" ? "browser" : "nowhere";
}

const PERMISSIONS = new Set(["notifications", "clipboard-read", "clipboard-sanitized-write", "fullscreen", "media"]);

/** Electron grants a page everything unless told otherwise. */
export function accountPermission(permission: string, requestingUrl: string, origin: string): boolean {
  return PERMISSIONS.has(permission) && URL.parse(requestingUrl)?.origin === origin;
}

/** The error page's link to the local view, never loaded: main.ts acts on it, from that page only. */
export const openLocalUrl = (origin: string) => `${origin}/?ucch-open-local`;

/** The same, for choosing another server. */
export const changeServerUrl = (origin: string) => `${origin}/?ucch-change-server`;

/** Shown instead of an empty window when the server cannot be reached. */
export function accountErrorPage(origin: string, reason: string, local = false): string {
  const safe = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const page = `<!doctype html><meta charset="utf-8"><title>UCCH</title>
<body style="font:16px system-ui;background:#0b0b0c;color:#eee;display:grid;place-content:center;height:100vh;margin:0;text-align:center">
<h1 style="font-size:20px">Could not reach ${safe(new URL(origin).host)}</h1>
<p>${safe(reason)}</p><p><a style="color:#5cc" href="${safe(origin)}/">Try again</a></p>
${local ? `<p><a style="color:#5cc" href="${safe(openLocalUrl(origin))}">Work on this computer's projects</a></p>` : ""}
<p><a style="color:#5cc" href="${safe(changeServerUrl(origin))}">Change server</a></p>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(page)}`;
}
