import { describe, expect, it } from "vitest";
import { allowedOriginsWith, clientIp, isConnectRequest, isLoopbackAddress, requestIsHttps, type RequestLike } from "./request-origin.js";

const TUNNEL = "quiet-river-1234.trycloudflare.com";

function request(overrides: Partial<RequestLike> & { peer?: string; headers?: RequestLike["headers"] } = {}): RequestLike {
  const { peer = "127.0.0.1", ...rest } = overrides;
  return {
    ip: "127.0.0.1",
    socket: { remoteAddress: peer },
    ...rest,
    headers: { host: TUNNEL, "cf-ray": "8a1b2c3d4e5f-AMS", "cf-connecting-ip": "203.0.113.7", ...rest.headers },
  };
}

describe("isConnectRequest", () => {
  it("is true for a request cloudflared carried to the tunnel's host", () => {
    expect(isConnectRequest(request(), TUNNEL)).toBe(true);
    expect(isConnectRequest(request({ headers: { host: `${TUNNEL.toUpperCase()}:443` } }), TUNNEL)).toBe(true);
    expect(isConnectRequest(request({ peer: "::ffff:127.0.0.1" }), TUNNEL)).toBe(true);
  });

  it("is false with no tunnel, another host, a remote peer or no cf-ray", () => {
    expect(isConnectRequest(request(), null)).toBe(false);
    expect(isConnectRequest(request({ headers: { host: "ucch.example.com" } }), TUNNEL)).toBe(false);
    expect(isConnectRequest(request({ peer: "198.51.100.2" }), TUNNEL)).toBe(false);
    expect(isConnectRequest(request({ headers: { "cf-ray": undefined } }), TUNNEL)).toBe(false);
  });
});

describe("clientIp", () => {
  it("takes Cloudflare's address for a tunnel request, so visitors are told apart", () => {
    expect(clientIp(request(), TUNNEL)).toBe("203.0.113.7");
    expect(clientIp(request({ headers: { "cf-connecting-ip": "2001:db8::1" } }), TUNNEL)).toBe("2001:db8::1");
  });

  it("ignores a CF-Connecting-IP a direct visitor made up", () => {
    const forged = request({ peer: "198.51.100.2", ip: "198.51.100.2", headers: { host: "ucch.example.com" } });
    expect(clientIp(forged, TUNNEL)).toBe("198.51.100.2");
  });

  it("falls back to Fastify's address for a malformed header", () => {
    expect(clientIp(request({ headers: { "cf-connecting-ip": "not an ip; drop table" } }), TUNNEL)).toBe("127.0.0.1");
  });
});

describe("requestIsHttps", () => {
  it("is true on an https server, or when a trusted proxy says https", () => {
    expect(requestIsHttps(request({ protocol: "http" }), "https")).toBe(true);
    expect(requestIsHttps(request({ protocol: "https" }), "http")).toBe(true);
    expect(requestIsHttps(request({ protocol: "http" }), "http")).toBe(false);
  });
});

describe("allowedOriginsWith", () => {
  it("adds the tunnel's origin only while there is one", () => {
    const base = new Set(["https://ucch.example.com"]);
    expect([...allowedOriginsWith(base, null)]).toEqual(["https://ucch.example.com"]);
    expect(allowedOriginsWith(base, `https://${TUNNEL}`).has(`https://${TUNNEL}`)).toBe(true);
    // The configured set itself is never changed.
    expect(base.size).toBe(1);
  });
});

it("recognises loopback addresses", () => {
  expect(isLoopbackAddress("127.0.0.1")).toBe(true);
  expect(isLoopbackAddress("127.8.0.1")).toBe(true);
  expect(isLoopbackAddress("::1")).toBe(true);
  expect(isLoopbackAddress("10.0.0.1")).toBe(false);
  expect(isLoopbackAddress(undefined)).toBe(false);
});
