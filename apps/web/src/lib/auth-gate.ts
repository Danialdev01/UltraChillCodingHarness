/**
 * Which addresses need a session before anything renders.
 *
 * The proxy sends a visitor with no session cookie straight to the
 * sign-in page from here, rather than rendering the app shell only for it to
 * find out and redirect. Only the cookie's *absence* is decided here: whether
 * one that is present is still valid is the API's call, made by the shell.
 */
const PUBLIC = [
  /^\/login(?:\/|$)/,
  /^\/register\/?$/,
  // First setup of a new server: there is no account yet.
  /^\/setup\/?$/,
  // A file share link and an email invite: whoever holds one may not have an account yet.
  /^\/s\/[^/]+\/?$/,
  /^\/join\/[^/]+\/?$/,
  // Pairing a new device (its link holds the token), and a new device
  // waiting for approval (plan9): neither has a usable session yet.
  /^\/pair\/?$/,
  /^\/approve-device\/?$/,
  // UCCH Native downloads (plan14 §7): for people who have not signed in on this computer yet.
  /^\/download(?:\/linux\.sh)?\/?$/,
  /^\/healthz$/,
  /^\/offline$/,
  /^\/dev(?:\/|$)/,
  /^\/(?:icon|apple-icon|icon-\d+|icon-maskable-\d+)(?:\.\w+)?$/,
  /^\/manifest\.webmanifest$/,
  /^\/sw\.js$/,
  /^\/swe-worker-[\w-]+\.js$/,
];

export const SESSION_COOKIE = "ucch_session";

export function needsSession(pathname: string): boolean {
  return !PUBLIC.some((pattern) => pattern.test(pathname));
}

/**
 * Where to come back to after signing in: the page asked for, when it is one
 * of this app's own paths. Anything else -- another origin, a protocol-
 * relative `//host`, the sign-in page itself -- lands on the home page.
 */
export function safeNext(next: string | null | undefined): string | null {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return null;
  if (/^\/login(?:[/?#]|$)/.test(next) || /^\/api(?:\/|$)/.test(next)) return null;
  return next;
}
