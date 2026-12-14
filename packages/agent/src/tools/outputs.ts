import { OUTPUT_TOOL_NAMES as SHARED_OUTPUT_TOOL_NAMES } from "@ucch/protocol/plain";
import { z } from "zod/v4";
import { defineTool } from "../tool.js";

/**
 * The way back to tool output the loop hid (plan12).
 *
 * A result over `CAPTURE_THRESHOLD_BYTES` reaches the model as its head, a
 * marker naming an `out_…` handle and its tail; the whole of it sits in the
 * server's `tool_outputs` store. These two read it back, scoped to the
 * calling thread. The server does the work (`ToolContext.outputs`), and maps
 * these exact argument names, so they are shared with the bridge's tools of
 * the same name.
 */

export const OUTPUT_TOOL_NAMES: readonly string[] = SHARED_OUTPUT_TOOL_NAMES;

// Not pattern-checked: a mistyped handle reads as "not found" from the server,
// which says more than a schema rejection would.
const Handle = z.string().min(1).max(40).describe("An output's handle, out_ and ten characters, from a 'hidden: output out_…' marker.");

export const outputSearch = defineTool({
  name: "output_search",
  description:
    "Search output that was hidden from earlier tool results in this session — test logs, builds, pages. Use the handle from a 'hidden: output out_…' marker to search one output.",
  permission: "read",
  inputSchema: z.strictObject({
    query: z.string().min(1).max(400).describe("Words, an identifier, a path or an error message to find."),
    output_id: Handle.nullable().describe("Search one output by its handle. Null searches every hidden output of this session."),
    limit: z.number().int().min(1).max(10).nullable().describe("How many hits. Null means 5."),
  }),
  run: (args, ctx) => ctx.outputs!.call("output_search", args, ctx),
});

export const outputRead = defineTool({
  name: "output_read",
  description: "Read lines of a hidden output by handle.",
  permission: "read",
  inputSchema: z.strictObject({
    output_id: Handle,
    from_line: z.number().int().min(1).nullable().describe("The first line to read, from 1. Null starts at the top."),
    lines: z.number().int().min(1).max(400).nullable().describe("How many lines, at most 400. Null reads the server's default."),
    grep: z.string().max(200).nullable().describe("A regular expression: only matching lines in the range, with 2 lines of context. Null returns them all."),
  }),
  run: (args, ctx) => ctx.outputs!.call("output_read", args, ctx),
});

export const outputTools = [outputSearch, outputRead];
