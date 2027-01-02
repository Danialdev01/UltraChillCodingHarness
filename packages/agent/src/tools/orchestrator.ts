import { ORCHESTRATOR_TOOL_TEXT, ReasoningEffort, STAFF_REPORT_TOOL } from "@ucch/protocol";
import { z } from "zod/v4";
import { defineTool, type ToolContext } from "../tool.js";

/**
 * An Orchestrator's tools and a staff session's report (plan20), answered by
 * the server. `read` although two of them act: they change no file, and the
 * server decides what an Orchestrator may do.
 */
const call = (name: string) => (args: object, ctx: ToolContext) =>
  ctx.coordination!(name, Object.fromEntries(Object.entries(args).filter(([, value]) => value !== null)), ctx);

export const orchestratorTools = [
  defineTool({ name: "orchestrator_start", description: ORCHESTRATOR_TOOL_TEXT.orchestrator_start, permission: "read", timeoutMs: 3_600_000,
    inputSchema: z.strictObject({
      title: z.string().min(1).max(120), brief: z.string().min(1).max(40_000), model: z.string().max(200).nullable(),
      size: z.enum(["light", "standard", "deep"]).nullable(), effort: z.enum(ReasoningEffort.options).nullable(),
      task_id: z.string().uuid().nullable(), files: z.array(z.string().max(500)).max(50).nullable(),
    }), run: (args, ctx) => call("orchestrator_start")(args, ctx) }),
  defineTool({ name: "orchestrator_sessions", description: ORCHESTRATOR_TOOL_TEXT.orchestrator_sessions, permission: "read", inputSchema: z.strictObject({}), run: (args, ctx) => call("orchestrator_sessions")(args, ctx) }),
  defineTool({ name: "orchestrator_overlaps", description: ORCHESTRATOR_TOOL_TEXT.orchestrator_overlaps, permission: "read", inputSchema: z.strictObject({}), run: (args, ctx) => call("orchestrator_overlaps")(args, ctx) }),
  defineTool({ name: "orchestrator_stop", description: ORCHESTRATOR_TOOL_TEXT.orchestrator_stop, permission: "read", inputSchema: z.strictObject({ sessionId: z.string().uuid() }), run: (args, ctx) => call("orchestrator_stop")(args, ctx) }),
  defineTool({ name: "orchestrator_models", description: ORCHESTRATOR_TOOL_TEXT.orchestrator_models, permission: "read", inputSchema: z.strictObject({}), run: (args, ctx) => call("orchestrator_models")(args, ctx) }),
  defineTool({ name: "orchestrator_tasks", description: ORCHESTRATOR_TOOL_TEXT.orchestrator_tasks, permission: "read", inputSchema: z.strictObject({}), run: (args, ctx) => call("orchestrator_tasks")(args, ctx) }),
];

export const staffTools = [
  defineTool({ name: STAFF_REPORT_TOOL, description: ORCHESTRATOR_TOOL_TEXT.staff_report, permission: "read",
    inputSchema: z.strictObject({ status: z.enum(["done", "blocked"]), summary: z.string().min(1).max(8_000) }), run: (args, ctx) => call(STAFF_REPORT_TOOL)(args, ctx) }),
];
