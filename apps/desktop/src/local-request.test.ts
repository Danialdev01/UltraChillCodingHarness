import { expect, it } from "vitest";
import { isRuntimeUrl, localHeaders } from "./local-request.js";

const origin = "http://127.0.0.1:4123";
it("authorizes the current HTTP server and its WebSocket upgrade", () => {
  for (const url of [origin + "/api", "ws://127.0.0.1:4123/ws"]) {
    expect(localHeaders({ Accept: "*" }, url, origin, "key")).toEqual({ Accept: "*", "x-ucch-local": "key" });
  }
  expect(isRuntimeUrl("ws://127.0.0.1:4123/ws", origin)).toBe(false);
});

it.each([origin + "0/", origin + "@example.org", "ws://127.0.0.1:4124/ws",
  "https://example.org/", "file:///etc", "blob:" + origin + "/id", "invalid"])("strips the header on redirect to %s", url => {
  expect(localHeaders({ "X-UCCH-Local": "old", Accept: "*" }, url, origin, "key")).toEqual({ Accept: "*" });
});
