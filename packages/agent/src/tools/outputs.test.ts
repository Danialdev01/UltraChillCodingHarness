import { describe, expect, it, vi } from "vitest";
import type { OutputStore, ToolContext } from "../tool.js";
import { outputRead, outputSearch } from "./outputs.js";

/** The store's `call`, recorded: the server answers both tools. */
function context() {
  const call = vi.fn<OutputStore["call"]>(async (name) => ({ content: `answered ${name}` }));
  const outputs: OutputStore = { store: async () => ({ id: "out_aaaaaaaaaa", bytes: 0, lines: 0 }), call };
  return { call, ctx: { outputs, threadId: "t", turnId: "u", toolUseId: "c", signal: new AbortController().signal } as unknown as ToolContext };
}

describe("output_search", () => {
  it("is a read, described as the plan has it", () => {
    expect(outputSearch.permission).toBe("read");
    expect(outputSearch.description).toBe(
      "Search output that was hidden from earlier tool results in this session — test logs, builds, pages. Use the handle from a 'hidden: output out_…' marker to search one output.",
    );
  });

  it("hands its arguments to the store under the names the server maps", async () => {
    const { call, ctx } = context();
    const args = outputSearch.inputSchema.parse({ query: "FAIL", output_id: "out_7k2m9q4xfa", limit: 3 });
    expect(await outputSearch.run(args, ctx)).toEqual({ content: "answered output_search" });
    expect(call).toHaveBeenCalledWith("output_search", { query: "FAIL", output_id: "out_7k2m9q4xfa", limit: 3 }, ctx);
  });

  it("bounds its arguments", () => {
    const parse = (input: unknown) => outputSearch.inputSchema.safeParse(input).success;
    expect(parse({ query: "x", output_id: null, limit: null })).toBe(true);
    expect(parse({ query: "", output_id: null, limit: null })).toBe(false);
    expect(parse({ query: "x".repeat(401), output_id: null, limit: null })).toBe(false);
    expect(parse({ query: "x", output_id: null, limit: 11 })).toBe(false);
    expect(parse({ query: "x", output_id: null, limit: 0 })).toBe(false);
  });
});

describe("output_read", () => {
  it("is a read, described as the plan has it", () => {
    expect(outputRead.permission).toBe("read");
    expect(outputRead.description).toBe("Read lines of a hidden output by handle.");
  });

  it("hands its arguments to the store under the names the server maps", async () => {
    const { call, ctx } = context();
    const args = outputRead.inputSchema.parse({ output_id: "out_7k2m9q4xfa", from_line: 40, lines: 20, grep: "Error" });
    expect(await outputRead.run(args, ctx)).toEqual({ content: "answered output_read" });
    expect(call).toHaveBeenCalledWith(
      "output_read",
      { output_id: "out_7k2m9q4xfa", from_line: 40, lines: 20, grep: "Error" },
      ctx,
    );
  });

  it("bounds its arguments", () => {
    const parse = (input: unknown) => outputRead.inputSchema.safeParse(input).success;
    expect(parse({ output_id: "out_7k2m9q4xfa", from_line: null, lines: null, grep: null })).toBe(true);
    expect(parse({ output_id: "out_7k2m9q4xfa", from_line: 0, lines: null, grep: null })).toBe(false);
    expect(parse({ output_id: "out_7k2m9q4xfa", from_line: null, lines: 401, grep: null })).toBe(false);
    expect(parse({ output_id: "out_7k2m9q4xfa", from_line: null, lines: null, grep: "x".repeat(201) })).toBe(false);
  });
});
