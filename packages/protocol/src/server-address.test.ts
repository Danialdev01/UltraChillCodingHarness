import { describe, expect, it } from "vitest";
import { isLocalHost, parseServerAddress } from "./server-address.js";

const origin = (input: string) => {
  const result = parseServerAddress(input);
  return result.ok ? result.address.origin : null;
};

describe("parseServerAddress", () => {
  it.each([
    ["ucch.example.com", "https://ucch.example.com"],
    ["  UCCH.Example.com/ ", "https://ucch.example.com"],
    ["https://ucch.example.com:443", "https://ucch.example.com"],
    ["ucch.example.com:8443", "https://ucch.example.com:8443"],
    ["http://10.0.0.2:3000", "http://10.0.0.2:3000"],
    ["localhost:3000", "http://localhost:3000"],
    ["https://localhost", "https://localhost"],
    ["https://[::1]:3000", "https://[::1]:3000"],
  ])("reads %s", (input, expected) => {
    expect(origin(input)).toBe(expected);
  });

  it.each(["", "ftp://ucch.example.com", "javascript:alert(1)", "https://me:pw@ucch.example.com", "https://ucch.example.com/app", "ucch.example.com?x=1", "ucch_1.example.com", "-a.example.com", "a..com", "two words"])(
    "refuses %j",
    (input) => {
      expect(parseServerAddress(input).ok).toBe(false);
    },
  );
});

it("knows which hosts are on this computer or its network", () => {
  for (const host of ["localhost", "a.localhost", "127.0.0.1", "[::1]", "192.168.1.4", "172.20.0.1", "100.100.1.1", "[fd00::1]", "nas.local"]) expect(isLocalHost(host), host).toBe(true);
  for (const host of ["ucch.example.com", "8.8.8.8", "172.32.0.1", "10.example.com", "localhost.example.com", "[2001:db8::1]"]) expect(isLocalHost(host), host).toBe(false);
});
