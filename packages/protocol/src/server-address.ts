/**
 * The address people open a server at. A server's own setup, its settings
 * and the desktop app's "which server?" screen all read it with this, so the
 * same thing typed in any of them means the same address.
 */

export interface ServerAddress {
  /** `https://ucch.example.com`, with the port when it is not the scheme's own. */
  origin: string;
  scheme: "http" | "https";
  hostname: string;
  port: number | null;
}

export type ServerAddressResult = { ok: true; address: ServerAddress } | { ok: false; error: string };

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export const isIpHost = (hostname: string): boolean => IPV4.test(hostname) || hostname.startsWith("[");

const isLoopbackHost = (hostname: string): boolean =>
  hostname === "localhost" || hostname.endsWith(".localhost") || /^127\./.test(hostname) || hostname === "[::1]";

/** An address only this computer or its own network can reach, where plain http is usual. */
export function isLocalHost(hostname: string): boolean {
  if (isLoopbackHost(hostname) || hostname.endsWith(".local") || hostname.endsWith(".internal")) return true;
  // fc00::/7 and fe80::/10; Tailscale's range is 100.64.0.0/10.
  if (/^\[(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(hostname)) return true;
  return IPV4.test(hostname) && /^(?:10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(hostname);
}

/** Reads `ucch.example.com` or a full `http(s)://` address. A bare name is https, except on this computer. */
export function parseServerAddress(input: string): ServerAddressResult {
  const text = input.trim();
  const fail = (error: string): ServerAddressResult => ({ ok: false, error });
  if (!text) return fail("Enter a domain, such as ucch.example.com.");
  if (text.length > 300) return fail("That address is too long.");
  const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  let url: URL;
  try {
    url = new URL(full ? text : `https://${text}`);
  } catch {
    return fail("That is not a valid address. Try one like ucch.example.com.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return fail("The address must start with https:// or http://.");
  if (url.username || url.password) return fail("Leave the username and password out of the address.");
  if (url.pathname !== "/" || url.search || url.hash) return fail("Enter only the domain, with nothing after it.");
  const hostname = url.hostname;
  if (!isIpHost(hostname) && (hostname.length > 253 || !hostname.split(".").every((label) => LABEL.test(label)))) {
    return fail("That is not a valid domain. Try one like ucch.example.com.");
  }
  if (!full && isLoopbackHost(hostname)) {
    // Parsed again, since a port of 80 or 443 is kept or dropped by scheme.
    url = new URL(`http://${text}`);
  }
  return {
    ok: true,
    address: {
      origin: url.origin,
      scheme: url.protocol === "https:" ? "https" : "http",
      hostname,
      port: url.port ? Number(url.port) : null,
    },
  };
}

/** What came of asking an address whether this server answers there. */
export type AddressProbe = "ok" | "dns" | "certificate" | "refused" | "timeout" | "other" | "failed";

export interface AddressCheck {
  origin: string;
  app: AddressProbe;
  /** A live preview's address, `p{port}-{hash}.<domain>`; null for an IP address, which cannot have any. */
  preview: AddressProbe | null;
}

/** `GET /api/setup`. */
export interface SetupState {
  required: boolean;
  /** False when the environment already names the first account. */
  needsAccount: boolean;
}

/** `GET /api/server/address`. */
export interface ServerAddressView {
  origin: string;
  source: "environment" | "saved" | "default";
  canEdit: boolean;
}
