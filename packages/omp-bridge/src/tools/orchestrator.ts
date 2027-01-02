import { ORCHESTRATOR_TOOL_TEXT, STAFF_REPORT_TOOL, type OrchestratorTool } from "@ucch/protocol";
import { ReasoningEffort } from "@ucch/protocol";
import { z } from "zod";
import { failure } from "../call.js";
import { callCollaboration } from "../spawn.js";
import { tool } from "./tool.js";

/**
 * An Orchestrator's tools and a staff session's report (plan20) for Claude
 * Code and Codex: the native turn's (`packages/agent/src/tools/orchestrator.ts`),
 * answered by the server over the scheduler socket.
 */
const shapes: Record<OrchestratorTool | typeof STAFF_REPORT_TOOL, z.ZodRawShape> = {
  orchestrator_start: {
    title: z.string().min(1).max(120).describe("A few words naming the work"),
    brief: z.string().min(1).max(40_000).describe("Everything the session needs: goal, files, constraints, what done looks like, how to check it"),
    model: z.string().max(200).optional().describe("Only when the person named one, or the work needs it"),
    size: z.enum(["light", "standard", "deep"]).optional().describe("How much model the work needs; standard when left out"),
    effort: ReasoningEffort.optional(),
    task_id: z.string().uuid().optional().describe("The task from orchestrator_tasks this carries out"),
    files: z.array(z.string().max(500)).max(50).optional().describe("Files or folders it is expected to change, to spot overlaps"),
  },
  orchestrator_sessions: {},
  orchestrator_overlaps: {},
  orchestrator_stop: { sessionId: z.string().uuid() },
  orchestrator_models: {},
  orchestrator_tasks: {},
  [STAFF_REPORT_TOOL]: { status: z.enum(["done", "blocked"]), summary: z.string().min(1).max(8_000) },
};

/** A start waits for the session's folder, and for the person when only a billed key could run it. */
const WAIT_MS = 60 * 60_000;

const define = (name: OrchestratorTool | typeof STAFF_REPORT_TOOL) =>
  tool({
    name,
    description: ORCHESTRATOR_TOOL_TEXT[name],
    inputSchema: shapes[name],
    alwaysLoad: name === "orchestrator_start" || name === STAFF_REPORT_TOOL,
    annotations: { readOnlyHint: !["orchestrator_start", "orchestrator_stop", STAFF_REPORT_TOOL].includes(name), openWorldHint: false },
    run: async (args, ctx) => {
      const outcome = await callCollaboration(ctx.config, name, args as Record<string, unknown>, "this needs a UCCH turn", name === "orchestrator_start" ? WAIT_MS : 60_000);
      return "error" in outcome ? failure(outcome.error) : { content: [{ type: "text" as const, text: outcome.text }] };
    },
  });

export const orchestratorTools = (Object.keys(shapes) as (keyof typeof shapes)[]).filter((name) => name !== STAFF_REPORT_TOOL).map(define);
export const staffTools = [define(STAFF_REPORT_TOOL)];
