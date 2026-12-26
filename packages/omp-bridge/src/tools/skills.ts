import { SKILL_NAME_MAX, USE_SKILL_DESCRIPTION, USE_SKILL_TOOL } from "@ucch/protocol/plain";
import { z } from "zod";
import { failure } from "../call.js";
import { callCollaboration } from "../spawn.js";
import { tool } from "./tool.js";

/** A skill in Permission mode waits for the person, as long as `db_query` does. */
export const SKILL_WAIT_MS = 30 * 60 * 1000;

/**
 * `use_skill` for Claude Code and Codex: the native turn's tool
 * (`packages/agent/src/tools/skills.ts`), answered by the server over the
 * scheduler socket, which knows whose skills the turn's token stands for.
 *
 * Always loaded: it is small, it exists only when the person has skills
 * enabled, and a skill is worth using from the first call, not after a
 * ToolSearch round trip.
 */
export const useSkill = tool({
  name: USE_SKILL_TOOL,
  description: USE_SKILL_DESCRIPTION,
  annotations: { readOnlyHint: true, openWorldHint: false },
  alwaysLoad: true,
  inputSchema: {
    name: z.string().min(1).max(SKILL_NAME_MAX).describe("The skill's name, exactly as <skills> lists it."),
  },
  run: async (args, ctx) => {
    const outcome = await callCollaboration(ctx.config, USE_SKILL_TOOL, args, "skills need a UCCH turn", SKILL_WAIT_MS);
    return "error" in outcome ? failure(outcome.error) : { content: [{ type: "text" as const, text: outcome.text }] };
  },
});
