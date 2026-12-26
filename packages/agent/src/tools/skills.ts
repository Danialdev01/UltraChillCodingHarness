import { USE_SKILL_DESCRIPTION, USE_SKILL_TOOL } from "@ucch/protocol/plain";
import { z } from "zod/v4";
import { defineTool, type ToolResult } from "../tool.js";

/**
 * `use_skill`: one of the person's skills (Settings → Account), loaded when
 * the model decides it fits. The turn's catalog (`<skills>`) names them;
 * the server binds `ctx.skills` to the turn's owner, and answers only for
 * a skill that is still enabled.
 */
export const useSkill = defineTool({
  name: USE_SKILL_TOOL,
  description: USE_SKILL_DESCRIPTION,
  permission: "read",
  inputSchema: z.strictObject({
    name: z.string().describe("The skill's name, exactly as <skills> lists it."),
  }),
  async run(input, ctx): Promise<ToolResult> {
    if (!ctx.skills) return { content: "No skills are available on this turn.", isError: true };
    const name = input.name.trim();
    const body = await ctx.skills(name);
    if (body === null) {
      return { content: `There is no enabled skill called ${JSON.stringify(name)}. Use a name from <skills>.`, isError: true };
    }
    if (typeof body !== "string") return { content: body.error, isError: true };
    return { content: body, display: { title: name } };
  },
});
