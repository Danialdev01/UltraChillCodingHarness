import { ENV_REQUEST_ID_DESCRIPTION, ENV_TOOL_DESCRIPTIONS } from "@ucch/protocol/plain";
import { z } from "zod";
import { failure } from "../call.js";
import { callCollaboration } from "../spawn.js";
import { tool } from "./tool.js";

/** The server's own 25-minute wait for a person, then the longest command: it answers before this runs out. */
export const ENV_TOOL_WAIT_MS = 40 * 60 * 1000;

const RequestId = z.string().max(64).optional().describe(ENV_REQUEST_ID_DESCRIPTION);

/**
 * The project's environment variables, for Claude Code and Codex: the three
 * tools a native turn has (`packages/agent/src/tools/env.ts`), answered by
 * the server. No value ever passes through this process.
 */
const definitions: { name: keyof typeof ENV_TOOL_DESCRIPTIONS; readOnly: boolean; inputSchema: z.ZodRawShape }[] = [
  { name: "env_list", readOnly: true, inputSchema: {} },
  {
    name: "env_request",
    readOnly: false,
    inputSchema: {
      request_id: RequestId,
      method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]).optional(),
      url: z.string().max(8_000).optional().describe("https:// address. The website's name is written out."),
      headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
      body: z.string().max(200_000).optional().describe("Set a content-type header too: a value is escaped for JSON or form bodies."),
      basic_auth: z.object({ username: z.string(), password: z.string() }).optional(),
      save_to: z.string().max(500).optional().describe("Project path to save the response's body to. Without it, text is shown and a file is saved under .agent/session/."),
    },
  },
  {
    name: "env_run",
    readOnly: false,
    inputSchema: {
      request_id: RequestId,
      command: z.string().max(20_000).optional(),
      variables: z.array(z.object({ name: z.string(), as: z.string().optional().describe("The name in the command's environment, when it differs.") })).optional(),
      cwd: z.string().max(1_000).optional().describe("Folder relative to the project's root."),
      timeout_ms: z.number().int().min(1_000).max(600_000).optional().describe("Default 120000."),
    },
  },
];

export const envTools = definitions.map(({ name, readOnly, inputSchema }) =>
  tool({
    name,
    description: ENV_TOOL_DESCRIPTIONS[name],
    annotations: { readOnlyHint: readOnly, openWorldHint: !readOnly },
    inputSchema,
    run: async (args, ctx) => {
      const outcome = await callCollaboration(ctx.config, name, args, "environment variables need a UCCH turn", name === "env_list" ? 30_000 : ENV_TOOL_WAIT_MS);
      return "error" in outcome ? failure(outcome.error) : { content: [{ type: "text" as const, text: outcome.text }] };
    },
  }),
);
