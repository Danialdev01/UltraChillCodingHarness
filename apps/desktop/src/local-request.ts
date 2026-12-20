/** Compare parsed origins so ports, credentials and lookalike hosts cannot match by prefix. */
export function isRuntimeUrl(url: string, origin: string, socket = false): boolean {
  const target = URL.parse(url);
  if (!target || target.username || target.password || target.protocol !== (socket ? "ws:" : "http:")) return false;
  return target.origin === (socket ? origin.replace(/^http:/, "ws:") : origin);
}

export function localHeaders(headers: Record<string, string>, url: string, origin: string, secret: string) {
  // Strip any previous hop's header even on redirects away from loopback.
  const result = { ...headers };
  for (const key of Object.keys(result)) {
    if (key.toLowerCase() === "x-ucch-local") delete result[key];
  }
  if (isRuntimeUrl(url, origin) || isRuntimeUrl(url, origin, true)) result["x-ucch-local"] = secret;
  return result;
}
