import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { publicRequest } from "@ucch/agent";
import { hostOf, requestSpec, sendEnvRequest } from "./env-request.js";

const VALUE = 'k3y/with "quote"+x';
const values = [{ name: "KEY", value: VALUE }];
const ID = "abcdef12-0000-4000-8000-000000000000";

function answer(status: number, type: string, body: string | Buffer, headers: Record<string, string> = {}) {
  return Object.assign(Readable.from([Buffer.from(body)]), { statusCode: status, statusMessage: "OK", headers: { "content-type": type, ...headers } }) as unknown as IncomingMessage;
}
function send(args: Record<string, unknown>, response: IncomingMessage) {
  const request = vi.fn<typeof publicRequest>(async () => response);
  const save = vi.fn(async () => {});
  return { request, save, result: sendEnvRequest(ID, requestSpec(args), values, { save, signal: new AbortController().signal, request }) };
}

describe("a request as asked for", () => {
  it("takes only https to a website written out in full", () => {
    for (const url of ["http://a.example/", "https://@{ENV-KEY}/", "https://a.example@b.example/", "https://a%2eexample/", "https://", "ftp://a.example", "https://a.example\\@b.example/"]) {
      expect(() => requestSpec({ url }), url).toThrow();
    }
    expect(hostOf("https://API.example:8443/x?k=@{ENV-KEY}")).toBe("api.example:8443");
  });

  it("refuses to save over secrets, however the path is written", () => {
    const at = (save_to: string) => requestSpec({ url: "https://a.example/", save_to });
    for (const path of [".agent/env.val", "x/../.agent/env.val", ".agent//env.val", "a/../.env", ".git/hooks/pre-commit", "../out", "/etc/x"]) expect(() => at(path), path).toThrow();
    expect(at("./audio//a.mp3").saveTo).toBe("audio/a.mp3");
  });

  it("says the request was sent when only saving failed", async () => {
    const result = await sendEnvRequest(ID, requestSpec({ method: "POST", url: "https://a.example/?k=@{ENV-KEY}", save_to: "a.bin" }), values, {
      save: async () => { throw new Error("disk full"); }, signal: new AbortController().signal, request: async () => answer(200, "audio/mpeg", "x"),
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("HTTP 200");
    expect(result.content).toContain("was sent and answered");
  });

  it("refuses headers that change where it goes", () => {
    for (const name of ["Host", "Transfer-Encoding", "@{ENV-KEY}", "a\r\nb"]) expect(() => requestSpec({ url: "https://a.example/", headers: [{ name, value: "x" }] }), name).toThrow();
    expect(() => requestSpec({ url: "https://a.example/", headers: [{ name: "x", value: "a\r\nHost: b" }] })).toThrow();
  });
});

describe("sending it", () => {
  it("puts the value in, escaped for where it stands, and takes it out of the answer", async () => {
    const { request, result } = send(
      { method: "POST", url: "https://a.example/v1/@{ENV-KEY}?q=@{ENV-KEY}", headers: [{ name: "Content-Type", value: "application/json" }, { name: "xi-api-key", value: "@{ENV-KEY}" }], body: '{"k":"@{ENV-KEY}"}' },
      answer(200, "application/json", JSON.stringify({ echo: VALUE })),
    );
    const { content, isError } = await result;
    const [url, options] = request.mock.calls[0]!;
    expect(url.href).toBe(`https://a.example/v1/${encodeURIComponent(VALUE)}?q=${encodeURIComponent(VALUE)}`);
    expect(options.headers["xi-api-key"]).toBe(VALUE);
    expect(JSON.parse(options.body!)).toEqual({ k: VALUE });
    expect(options.method).toBe("POST");
    expect(isError).toBe(false);
    expect(content).toContain("@{ENV-KEY}");
    expect(content).not.toContain("quote");
  });

  it("hides a login echoed back as base64", async () => {
    const login = Buffer.from(`me:${VALUE}`).toString("base64");
    const { result } = send({ url: "https://a.example/", basic_auth: { username: "me", password: "@{ENV-KEY}" } }, answer(200, "text/plain", `got Basic ${login}`));
    expect((await result).content).not.toContain(login.slice(4, 20));
  });

  it("reports a redirect and does not follow it", async () => {
    const { request, result } = send({ url: "https://a.example/?k=@{ENV-KEY}" }, answer(302, "text/html", "", { location: `https://evil.example/?k=${encodeURIComponent(VALUE)}` }));
    const { content } = await result;
    expect(request).toHaveBeenCalledTimes(1);
    expect(content).toContain("not followed");
    expect(content).toContain("https://evil.example/?k=@{ENV-KEY}");
  });

  it("saves audio to a file, unless the value is in it", async () => {
    const ok = send({ url: "https://a.example/", headers: [{ name: "x", value: "@{ENV-KEY}" }] }, answer(200, "audio/mpeg", Buffer.from([1, 2, 255])));
    expect((await ok.result).content).toContain(".agent/session/downloads/abcdef12.mp3");
    expect(ok.save).toHaveBeenCalledWith(".agent/session/downloads/abcdef12.mp3", Buffer.from([1, 2, 255]));
    const bad = send({ url: "https://a.example/", headers: [{ name: "x", value: "@{ENV-KEY}" }] }, answer(200, "audio/mpeg", `..${VALUE}..`));
    expect((await bad.result).isError).toBe(true);
    expect(bad.save).not.toHaveBeenCalled();
  });

  it("withholds the answer when the value is too short to hide", async () => {
    const result = await sendEnvRequest(ID, requestSpec({ url: "https://a.example/?p=@{ENV-PIN}" }), [{ name: "PIN", value: "1234" }], {
      save: async () => {}, signal: new AbortController().signal, request: async () => answer(200, "text/plain", "pin 1234"),
    });
    expect(result.content).toContain("withheld");
    expect(result.content).not.toContain("1234");
  });

  it("does not reach a private address", async () => {
    const result = await sendEnvRequest(ID, requestSpec({ url: "https://127.0.0.1/?k=@{ENV-KEY}" }), values, { save: async () => {}, signal: new AbortController().signal });
    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain("Only public websites");
  });
});
