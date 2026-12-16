import { z } from "zod";
import { callCollaboration } from "../spawn.js";
import { tool } from "./tool.js";
import { ompEnv, refuseForeignCredentials } from "../config.js";
import { failure } from "../call.js";

/**
 * The way back to tool output that was hidden behind a marker (plan12): the
 * same two tools a native turn has (`packages/agent/src/tools/outputs.ts`),
 * answered by the server over the scheduler socket, scoped to this turn's
 * thread. Listed only where the server stores outputs (`UCCH_BRIDGE_OUTPUTS=1`).
 * Kept short: both schemas count against the tool budget.
 */
const Handle = z.string().min(1).max(40);

const definitions: { name: string; description: string; inputSchema: z.ZodRawShape }[] = [
  {
    name: "output_search",
    description:
      "Search output that was hidden from earlier tool results in this session — test logs, builds, pages. Use the handle from a 'hidden: output out_…' marker to search one output.",
    inputSchema: {
      query: z.string().min(1).max(400),
      output_id: Handle.nullish(),
      limit: z.number().int().min(1).max(10).nullish(),
    },
  },
  {
    name: "output_read",
    description: "Read lines of a hidden output by handle.",
    inputSchema: {
      output_id: Handle,
      from_line: z.number().int().min(1).nullish(),
      lines: z.number().int().min(1).max(400).nullish(),
      grep: z.string().max(200).nullish(),
    },
  },
];

export const outputTools = definitions.map((definition) =>
  tool({
    ...definition,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (args, ctx) => {
      const refused = refuseForeignCredentials(ompEnv(ctx.config, ctx.parentEnv));
      if (refused) return failure(refused);
      const outcome = await callCollaboration(ctx.config, definition.name, args, "Hidden outputs need a UCCH turn");
      return "error" in outcome ? failure(outcome.error) : { content: [{ type: "text" as const, text: outcome.text }] };
    },
  }),
);
