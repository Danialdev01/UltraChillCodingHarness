import { ENV_REQUEST_ID_DESCRIPTION, ENV_TOOL_DESCRIPTIONS } from "@ucch/protocol/plain";
import { z } from "zod/v4";
import { defineTool } from "../tool.js";

/**
 * The project's environment variables, as tools. The server holds them,
 * asks a person and does the work (`ToolContext.env`); the agent only ever
 * has a name.
 *
 * Marked `read` for the generic gate on purpose, like `db_query`: the
 * server asks about every use itself, whatever the session's permission
 * mode or "allow all".
 */

/** The server's wait for a person, then the longest command. */
const ENV_TOOL_TIMEOUT_MS = 40 * 60_000;
const RequestId = z.string().max(64).nullable().describe(ENV_REQUEST_ID_DESCRIPTION);

export const envList = defineTool({
  name: "env_list",
  description: ENV_TOOL_DESCRIPTIONS.env_list,
  permission: "read",
  inputSchema: z.strictObject({}),
  run: (args, ctx) => ctx.env!("env_list", args, ctx),
});

export const envRequest = defineTool({
  name: "env_request",
  description: ENV_TOOL_DESCRIPTIONS.env_request,
  permission: "read",
  timeoutMs: ENV_TOOL_TIMEOUT_MS,
  inputSchema: z.strictObject({
    request_id: RequestId,
    method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]).nullable(),
    url: z.string().max(8_000).nullable().describe("https:// address. The website's name is written out."),
    headers: z.array(z.strictObject({ name: z.string(), value: z.string() })).nullable(),
    body: z.string().max(200_000).nullable().describe("Set a content-type header too: a value is escaped for JSON or form bodies."),
    basic_auth: z.strictObject({ username: z.string(), password: z.string() }).nullable(),
    save_to: z.string().max(500).nullable().describe("Project path to save the response's body to. Null shows text, and saves a file under .agent/session/."),
  }),
  run: (args, ctx) => ctx.env!("env_request", args, ctx),
});

export const envRun = defineTool({
  name: "env_run",
  description: ENV_TOOL_DESCRIPTIONS.env_run,
  permission: "read",
  timeoutMs: ENV_TOOL_TIMEOUT_MS,
  inputSchema: z.strictObject({
    request_id: RequestId,
    command: z.string().max(20_000).nullable(),
    variables: z
      .array(z.strictObject({ name: z.string(), as: z.string().nullable().describe("The name in the command's environment, when it differs.") }))
      .nullable(),
    cwd: z.string().max(1_000).nullable().describe("Folder relative to the project's root."),
    timeout_ms: z.number().int().min(1_000).max(600_000).nullable().describe("Null means 120 seconds."),
  }),
  run: (args, ctx) => ctx.env!("env_run", args, ctx),
});

export const envTools = [envList, envRequest, envRun];
