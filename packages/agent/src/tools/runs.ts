import { z } from "zod/v4";
import { EVALUATOR_TOOL_DESCRIPTIONS, RUN_TOOL_DESCRIPTIONS, type EvaluatorToolName, type RunToolName } from "@ucch/protocol";
import { defineTool, type ToolContext } from "../tool.js";

/**
 * A run's feature-list tools (plan15 L2): read the list, claim, submit,
 * note, block and propose. The server answers them through the same path
 * as the coordination tools, which finds the run from the turn's thread.
 * No tool sets `passing`: only the harness or the evaluator does.
 */
const Id = z.string().min(1).max(40);

const Change = z.strictObject({
  op: z.enum(["add", "edit", "remove"]),
  id: Id.nullable(),
  title: z.string().max(200).nullable(),
  category: z.enum(["ui", "api", "infra", "docs", "platform"]).nullable(),
  priority: z.number().int().min(0).max(9).nullable(),
  steps: z.array(z.string().max(500)).max(30).nullable(),
  acceptance_commands: z.array(z.string().max(2_000)).max(10).nullable(),
  acceptance_browser: z.boolean().nullable(),
  requires: z.array(z.string().max(40)).max(10).nullable(),
  reason: z.string().max(500).nullable(),
});

const run = (name: RunToolName | EvaluatorToolName) => (args: object, ctx: ToolContext) => ctx.coordination!(name, args as Record<string, unknown>, ctx);

const Criterion = z.strictObject({
  name: z.string().min(1).max(100),
  score: z.number().min(0).max(5),
  threshold: z.number().min(0).max(5),
  evidence: z.array(z.string().min(1).max(500)).max(20),
});

export const runTools = [
  defineTool({ name: "run_status", description: RUN_TOOL_DESCRIPTIONS.run_status, permission: "read",
    inputSchema: z.strictObject({}), run: (args, ctx) => run("run_status")(args, ctx) }),
  defineTool({ name: "run_feature_claim", description: RUN_TOOL_DESCRIPTIONS.run_feature_claim, permission: "write",
    inputSchema: z.strictObject({ id: Id }), run: (args, ctx) => run("run_feature_claim")(args, ctx) }),
  defineTool({ name: "run_feature_submit", description: RUN_TOOL_DESCRIPTIONS.run_feature_submit, permission: "write", timeoutMs: 120_000,
    inputSchema: z.strictObject({ id: Id, summary: z.string().max(4_000) }), run: (args, ctx) => run("run_feature_submit")(args, ctx) }),
  defineTool({ name: "run_feature_note", description: RUN_TOOL_DESCRIPTIONS.run_feature_note, permission: "write",
    inputSchema: z.strictObject({ id: Id, text: z.string().min(1).max(4_000) }), run: (args, ctx) => run("run_feature_note")(args, ctx) }),
  defineTool({ name: "run_feature_block", description: RUN_TOOL_DESCRIPTIONS.run_feature_block, permission: "write",
    inputSchema: z.strictObject({ id: Id, reason: z.string().min(1).max(2_000), needs: z.string().max(2_000).nullable() }), run: (args, ctx) => run("run_feature_block")(args, ctx) }),
  defineTool({ name: "run_features_propose", description: RUN_TOOL_DESCRIPTIONS.run_features_propose, permission: "write",
    inputSchema: z.strictObject({ changes: z.array(Change).min(1).max(300) }), run: (args, ctx) => run("run_features_propose")(args, ctx) }),
  // The evaluator reviews the contract before it answers: minutes, not seconds.
  defineTool({ name: "run_feature_contract", description: RUN_TOOL_DESCRIPTIONS.run_feature_contract, permission: "write", timeoutMs: 600_000,
    inputSchema: z.strictObject({ id: Id }), run: (args, ctx) => run("run_feature_contract")(args, ctx) }),
];

export const RUN_TOOLS: readonly string[] = runTools.map((tool) => tool.name);

/**
 * A run evaluator's own tools (plan15 L5b), offered only in its session
 * (`RegistryOptions.evaluator`): never to the agent whose work it judges.
 */
export const evaluatorTools = [
  defineTool({ name: "run_feature_verdict", description: EVALUATOR_TOOL_DESCRIPTIONS.run_feature_verdict, permission: "read",
    inputSchema: z.strictObject({ featureId: Id, verdict: z.enum(["pass", "fail"]), criteria: z.array(Criterion).min(1).max(12), repro: z.string().max(4_000).nullable() }),
    run: ({ repro, ...rest }, ctx) => run("run_feature_verdict")({ ...rest, ...(repro ? { repro } : {}) }, ctx) }),
  defineTool({ name: "run_evidence_command", description: EVALUATOR_TOOL_DESCRIPTIONS.run_evidence_command, permission: "read", timeoutMs: 900_000,
    inputSchema: z.strictObject({ command: z.string().min(1).max(2_000) }), run: (args, ctx) => run("run_evidence_command")(args, ctx) }),
];

export const EVALUATOR_TOOLS: readonly string[] = evaluatorTools.map((tool) => tool.name);
