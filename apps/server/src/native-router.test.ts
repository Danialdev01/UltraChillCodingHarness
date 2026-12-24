import { expect, it, vi } from "vitest";
import { createRouterClient } from "./native-router.js";

function fixture() {
  let receive!: Parameters<Parameters<typeof createRouterClient>[0]["on"]>[1];
  const postMessage = vi.fn();
  const client = createRouterClient({ postMessage, on: (_, handle) => { receive = handle; } });
  return { client, postMessage, reply: (index: number, data: Partial<Parameters<typeof receive>[0]["data"]>) =>
    receive({ data: { type: "router-response", id: postMessage.mock.calls[index]![0].id, ...data } }) };
}

it("keeps interleaved catalogue and model streams separate", async () => {
  const { client, reply, postMessage } = fixture();
  const chat = client("key-id", "prompt").text();
  const list = client().text();
  expect(postMessage.mock.calls[0]![0]).toMatchObject({ keyId: "key-id", body: "prompt" });
  reply(0, { chunk: Buffer.from("one") });
  reply(1, { chunk: Buffer.from("models") });
  reply(1, { done: true });
  reply(0, { chunk: Buffer.from("two") });
  reply(0, { done: true });
  await expect(chat).resolves.toBe("onetwo");
  await expect(list).resolves.toBe("models");
});

it("cancels upstream and ignores late packets", async () => {
  const { client, reply, postMessage } = fixture();
  const controller = new AbortController();
  const chat = client(undefined, "prompt", controller.signal).text();
  controller.abort();
  reply(0, { chunk: Buffer.from("late") });
  await expect(chat).rejects.toThrow("cancelled");
  expect(postMessage).toHaveBeenLastCalledWith({ type: "router-cancel", id: postMessage.mock.calls[0]![0].id });
});
