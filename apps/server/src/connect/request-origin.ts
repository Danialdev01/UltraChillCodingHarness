/**
 * Where a request came from, for UCCH Connect (plan9 §A).
 *
 * `cloudflared` runs beside the server and connects to it over loopback, which
 * `TRUSTED_PROXIES` believes by default. These helpers tell a request the
 * tunnel carried from one that came in directly, and find the visitor's own
 * address on it, so throttling and the Devices list see people rather than
 * 127.0.0.1.
 */

/** The parts of a Fastify request these helpers read; a plain object in tests. */
export interface RequestLike {
  headers: Record<string, string | string[] | undefined>;
  /** Fastify's address, after `trustProxy`. */
  ip: string;
  /** Fastify's scheme, after `trustProxy` (`X-Forwarded-Proto` from a trusted proxy). */
  protocol?: string;
  socket?: { remoteAddress?: string | undefined };
  raw?: { socket?: { remoteAddress?: string | undefined } };
}

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;

export function isLoopbackAddress(address: string | undefined): boolean {
  return Boolean(address && LOOPBACK.test(address));
}

function header(request: RequestLike, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** The host a request was sent to, lowercase and without its port. */
export function requestHost(request: RequestLike): string {
  return (header(request, "host") ?? "").toLowerCase().replace(/:\d+$/, "");
}

function peerAddress(request: RequestLike): string | undefined {
  return request.socket?.remoteAddress ?? request.raw?.socket?.remoteAddress;
}

/**
 * Whether the tunnel carried this request: it was sent to the tunnel's
 * hostname, came from `cloudflared` on this machine, and carries the
 * `cf-ray` Cloudflare stamps on every request. All three: someone on the
 * internet reaching the server directly cannot be from loopback.
 */
export function isConnectRequest(request: RequestLike, tunnelHost: string | null): boolean {
  if (!tunnelHost) return false;
  if (requestHost(request) !== tunnelHost.toLowerCase()) return false;
  if (!isLoopbackAddress(peerAddress(request))) return false;
  return Boolean(header(request, "cf-ray"));
}

/**
 * The visitor's address. Through the tunnel it is Cloudflare's
 * `CF-Connecting-IP`, which the edge sets and a client cannot. Otherwise it
 * is what `TRUSTED_PROXIES` made of the request, as before.
 */
export function clientIp(request: RequestLike, tunnelHost: string | null): string {
  if (isConnectRequest(request, tunnelHost)) {
    const forwarded = header(request, "cf-connecting-ip")?.trim();
    if (forwarded && forwarded.length <= 64 && /^[0-9a-fA-F:.]+$/.test(forwarded)) return forwarded;
  }
  return request.ip;
}

/**
 * Whether the browser reached the server over HTTPS, so a cookie set on the
 * answer must be `Secure`. True for a server whose public scheme is https,
 * and for any request a trusted proxy says arrived over https -- which every
 * tunnel request does, even to a server that is plain http locally.
 */
export function requestIsHttps(request: RequestLike, publicScheme: "http" | "https"): boolean {
  return publicScheme === "https" || request.protocol === "https";
}

/** The origins a browser may send state-changing requests from: the configured ones, plus the tunnel's while it is up. */
export function allowedOriginsWith(base: ReadonlySet<string>, tunnelUrl: string | null): Set<string> {
  const out = new Set(base);
  if (tunnelUrl) out.add(new URL(tunnelUrl).origin);
  return out;
}
