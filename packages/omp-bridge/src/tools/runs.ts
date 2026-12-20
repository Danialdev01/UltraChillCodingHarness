import { EVALUATOR_TOOL_DESCRIPTIONS, RUN_TOOL_DESCRIPTIONS, type EvaluatorToolName, type RunToolName } from "@ucch/protocol";
import { z } from "zod";
import { failure } from "../call.js";
import { callCollaboration } from "../spawn.js";
import { tool } from "./tool.js";

/**
 * A run's feature-list tools (plan15 L2) for Claude Code and Codex: the
 * native turn's `runs` group (`packages/agent/src/tools/runs.ts`), answered
 * by the server over the scheduler socket, which finds the run from the
 * turn's token. Listed only on a run's turns (`UCCH_BRIDGE_RUNS=1`), and
 * deferred behind ToolSearch like the rest. None of them sets `passing`.
 */
const Id = z.string().min(1).max(40);

const Change = z.object({
  op: z.enum(["add", "edit", "remove"]),
  id: Id.optional(),
  title: z.string().max(200).optional(),
  category: z.enum(["ui", "api", "infra", "docs", "platform"]).optional(),
  priority: z.number().int().min(0).max(9).optional(),
  steps: z.array(z.string().max(500)).max(30).optional(),
  acceptance_commands: z.array(z.string().max(2_000)).max(10).optional(),
  acceptance_browser: z.boolean().optional(),
  requires: z.array(z.string().max(40)).max(10).optional(),
  reason: z.string().max(500).optional(),
});

const shapes: Record<RunToolName, z.ZodRawShape> = {
  run_status: {},
  run_feature_claim: { id: Id },
  run_feature_submit: { id: Id, summary: z.string().max(4_000) },
  run_feature_note: { id: Id, text: z.string().min(1).max(4_000) },
  run_feature_block: { id: Id, reason: z.string().min(1).max(2_000), needs: z.string().max(2_000).optional() },
  run_features_propose: { changes: z.array(Change).min(1).max(300) },
  run_feature_contract: { id: Id },
};

/** How long the server may take to answer: a submit waits for the harness, a contract for a short evaluator pass. */
const WAIT_MS: Partial<Record<RunToolName | EvaluatorToolName, number>> = {
  run_feature_submit: 120_000,
  run_feature_contract: 600_000,
  run_evidence_command: 900_000,
};

export const runTools = (Object.keys(shapes) as RunToolName[]).map((name) =>
  tool({
    name,
    description: RUN_TOOL_DESCRIPTIONS[name],
    inputSchema: shapes[name],
    annotations: { readOnlyHint: name === "run_status", openWorldHint: false },
    run: async (args, ctx) => {
      const outcome = await callCollaboration(ctx.config, name, args as Record<string, unknown>, "run tools need a UCCH run", WAIT_MS[name] ?? 30_000);
      return "error" in outcome ? failure(outcome.error) : { content: [{ type: "text" as const, text: outcome.text }] };
    },
  }),
);

const Criterion = z.object({
  name: z.string().min(1).max(100),
  score: z.number().min(0).max(5),
  threshold: z.number().min(0).max(5),
  evidence: z.array(z.string().min(1).max(500)).max(20),
});

const evaluatorShapes: Record<EvaluatorToolName, z.ZodRawShape> = {
  run_feature_verdict: { featureId: Id, verdict: z.enum(["pass", "fail"]), criteria: z.array(Criterion).min(1).max(12), repro: z.string().max(4_000).optional() },
  run_evidence_command: { command: z.string().min(1).max(2_000) },
};

/**
 * A run evaluator's own tools (plan15 L5b), listed only in its session
 * (`UCCH_BRIDGE_EVALUATOR=1`): never to the agent whose work it judges.
 */
export const evaluatorTools = (Object.keys(evaluatorShapes) as EvaluatorToolName[]).map((name) =>
  tool({
    name,
    description: EVALUATOR_TOOL_DESCRIPTIONS[name],
    inputSchema: evaluatorShapes[name],
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (args, ctx) => {
      const outcome = await callCollaboration(ctx.config, name, args as Record<string, unknown>, "evaluator tools need a UCCH run", WAIT_MS[name] ?? 30_000);
      return "error" in outcome ? failure(outcome.error) : { content: [{ type: "text" as const, text: outcome.text }] };
    },
  }),
);
