import { expect, it, vi } from "vitest";
import { routerRelay } from "./router-relay.js";

it("requires an owner session and reports a disconnected account", () => {
  const send = vi.fn();
  routerRelay(() => null, send).request({ id: "1", body: "prompt" });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: "1", error: expect.any(String) }));
});

it("restricts destinations and uses the cloud session for streaming", async () => {
  const send = vi.fn();
  const fetch = vi.fn(async () => new Response("stream"));
  const relay = routerRelay(() => ({ session: { fetch }, origin: "https://cloud.example", owner: "a" }), send);
  relay.request({ id: "1", body: "prompt", keyId: "key" });
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: "router-response", id: "1", done: true }));
  expect(fetch).toHaveBeenCalledWith("https://cloud.example/api/native-router/chat", expect.objectContaining({
    credentials: "include", redirect: "error", method: "POST",
    headers: expect.objectContaining({ "x-router-owner": "a", "x-router-key": "key" }),
  }));
  expect(send.mock.calls[0]![0].chunk).toEqual(new TextEncoder().encode("stream"));
});
