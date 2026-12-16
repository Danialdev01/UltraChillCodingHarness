import { CAPTURE_THRESHOLD_BYTES, outputExcerpt } from "@ucch/protocol/plain";
import { describe, expect, it, vi } from "vitest";
import { captureResult, outputTitle, shouldCapture, type Capturable } from "./capture.js";
import type { OutputStore } from "./tool.js";
import { clamp } from "./tools/format.js";

const HANDLE = "out_7k2m9q4xfa";

function store(fail = false) {
  const calls: Parameters<OutputStore["store"]>[0][] = [];
  const outputs: OutputStore = {
    store: vi.fn(async (input) => {
      calls.push(input);
      if (fail) throw new Error("database is down");
      return { id: HANDLE, bytes: Buffer.byteLength(input.text), lines: input.text.split("\n").length };
    }),
    call: async () => ({ content: "" }),
  };
  return { outputs, calls };
}

const options = (outputs: OutputStore | undefined, tool = "bash") => ({
  store: outputs,
  threadId: "thread",
  turnId: "turn",
  tool,
  title: "pnpm test",
});

/** A log of numbered lines, exactly `bytes` long. */
function log(bytes: number): string {
  let text = "";
  for (let i = 1; text.length < bytes; i++) text += `line ${i}: ${"x".repeat(40)}\n`;
  return text.slice(0, bytes - 1) + "\n";
}

describe("captureResult", () => {
  it("leaves an 8,191-byte result untouched", async () => {
    const { outputs, calls } = store();
    const content = log(CAPTURE_THRESHOLD_BYTES - 1);
    const result = await captureResult<Capturable>({ content }, options(outputs));
    expect(calls).toHaveLength(0);
    expect(result.content).toBe(content);
    expect(result.outputId).toBeUndefined();
    expect(result.rawBytes).toBe(8_191);
  });

  it("captures an 8,193-byte one: stored whole, shown as head, marker and tail", async () => {
    const { outputs, calls } = store();
    const content = log(CAPTURE_THRESHOLD_BYTES + 1);
    const result = await captureResult<Capturable>({ content }, options(outputs));
    expect(calls).toEqual([{ threadId: "thread", turnId: "turn", tool: "bash", title: "pnpm test", text: content }]);
    expect(result.outputId).toBe(HANDLE);
    expect(result.rawBytes).toBe(8_193);
    expect(result.content).toBe(outputExcerpt(content, HANDLE).content);
    expect(result.content).toContain(`hidden: output ${HANDLE}`);
    expect(Buffer.byteLength(result.content)).toBeLessThan(6_000);
  });

  it("splits head and tail at a newline, so no line is cut", async () => {
    const { outputs } = store();
    const content = log(40_000);
    const lines = new Set(content.split("\n"));
    const result = await captureResult<Capturable>({ content }, options(outputs));
    const [head, tail] = result.content.split(/\n\n… .* …\n\n/);
    for (const line of head!.split("\n").filter(Boolean)) expect(lines.has(line)).toBe(true);
    for (const line of tail!.split("\n").filter(Boolean)) expect(lines.has(line)).toBe(true);
    expect(head!.startsWith("line 1: ")).toBe(true);
    expect(tail!.endsWith(`${content.trimEnd().split("\n").at(-1)}\n`)).toBe(true);
  });

  it("stores the raw text when the tool clamped it, and never keeps raw", async () => {
    const { outputs, calls } = store();
    const raw = log(100_000);
    const result = await captureResult<Capturable>({ content: clamp(raw), raw }, options(outputs));
    expect(calls[0]!.text).toBe(raw);
    expect(result.rawBytes).toBe(100_000);
    expect(result.content).toBe(outputExcerpt(raw, HANDLE).content);
    expect("raw" in result).toBe(false);
  });

  it("falls back to the clamp when the store fails", async () => {
    const { outputs } = store(true);
    const onError = vi.fn();
    const raw = log(100_000);
    const result = await captureResult<Capturable>({ content: clamp(raw), raw }, { ...options(outputs), onError });
    expect(result.content).toBe(clamp(raw));
    expect(result.outputId).toBeUndefined();
    expect(result.rawBytes).toBe(100_000);
    expect("raw" in result).toBe(false);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("without a store, keeps the clamp and still counts the raw bytes", async () => {
    const raw = log(50_000);
    const result = await captureResult<Capturable>({ content: clamp(raw), raw }, options(undefined));
    expect(result.content).toBe(clamp(raw));
    expect(result.rawBytes).toBe(50_000);
    expect("raw" in result).toBe(false);
  });

  it("skips read_file, the output tools and results with pictures", async () => {
    const content = log(20_000);
    for (const tool of ["read_file", "output_read", "output_search"]) {
      const { outputs, calls } = store();
      const result = await captureResult<Capturable>({ content }, options(outputs, tool));
      expect(calls).toHaveLength(0);
      expect(result.content).toBe(content);
      expect(result.rawBytes).toBe(20_000);
    }
    const { outputs, calls } = store();
    await captureResult<Capturable>({ content, images: [{}] }, options(outputs, "browser_screenshot"));
    expect(calls).toHaveLength(0);
  });

  it("counts bytes, not characters", () => {
    // 2,731 three-byte characters: 8,193 bytes in 2,731 characters.
    expect(shouldCapture("bash", {}, Buffer.byteLength("€".repeat(2_731)))).toBe(true);
  });
});

describe("outputTitle", () => {
  it("labels an output by the command, URL, path or query it came from", () => {
    expect(outputTitle("bash", { command: "pnpm test", timeout_ms: null })).toBe("pnpm test");
    expect(outputTitle("web_fetch", JSON.stringify({ url: "https://example.com" }))).toBe("https://example.com");
    expect(outputTitle("doc_read", { path: "a.pdf", pages: null })).toBe("a.pdf");
    expect(outputTitle("web_search", { query: "vitest" })).toBe("vitest");
  });

  it("falls back to the tool's name, and keeps a long one to one short line", () => {
    expect(outputTitle("current_time", {})).toBe("current_time");
    expect(outputTitle("bash", "not json")).toBe("bash");
    const title = outputTitle("bash", { command: `echo ${"a".repeat(500)}\nexit 1` });
    expect(title.length).toBe(200);
    expect(title).not.toContain("\n");
  });
});
