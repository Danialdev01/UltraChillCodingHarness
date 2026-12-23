import { REMOTE_SSH_TOOLS, type RemoteSshTool } from "@ucch/protocol/plain";
import { z } from "zod";
import { failure } from "../call.js";
import { callCollaboration } from "../spawn.js";
import { tool } from "./tool.js";

/**
 * The Terminal section's agent on a CLI harness (`UCCH_BRIDGE_SSH=1`): the
 * native remote toolset (`bash`, `read_file`, `write_file`, `edit_file`,
 * `delete_file`) under `ssh_` names, with the same arguments. The server
 * runs each with the native tool on the conversation's SSH connection,
 * after the person approves it in the chat. Kept short: they are the
 * whole tool list such a turn has.
 */

/** How long one call waits for the server: a person's approval can take a while (`DB_QUERY_WAIT_MS`). */
export const SSH_TOOL_WAIT_MS = 30 * 60 * 1000;

const Path = z.string().describe("Path on the server; relative paths start at the login's home");

const definitions: Record<RemoteSshTool, { description: string; readOnly: boolean; inputSchema: z.ZodRawShape }> = {
  ssh_bash: {
    description: "Run a shell command on the SSH server (bash -lc).",
    readOnly: false,
    inputSchema: {
      command: z.string(),
      timeout_ms: z.number().int().min(1_000).max(600_000).nullish().describe("Default 120000"),
    },
  },
  ssh_read_file: {
    description: "Read a file on the SSH server, with line numbers.",
    readOnly: true,
    inputSchema: {
      path: Path,
      offset: z.number().int().min(1).nullish().describe("First line, 1-based"),
      limit: z.number().int().min(1).nullish(),
    },
  },
  ssh_write_file: {
    description: "Write a whole file on the SSH server, creating folders.",
    readOnly: false,
    inputSchema: { path: Path, content: z.string() },
  },
  ssh_edit_file: {
    description: "Replace an exact string in a file on the SSH server; it must be unique unless replace_all.",
    readOnly: false,
    inputSchema: { path: Path, old_string: z.string(), new_string: z.string(), replace_all: z.boolean().nullish() },
  },
  ssh_delete_file: {
    description: "Delete one file on the SSH server.",
    readOnly: false,
    inputSchema: { path: Path },
  },
};

export const sshTools = REMOTE_SSH_TOOLS.map((name) => {
  const { readOnly, ...definition } = definitions[name];
  return tool({
    name,
    ...definition,
    annotations: { readOnlyHint: readOnly, openWorldHint: true },
    // The only tools such a turn has: never deferred behind ToolSearch.
    alwaysLoad: true,
    run: async (args, ctx) => {
      const outcome = await callCollaboration(ctx.config, name, args as Record<string, unknown>, "the ssh tools need a UCCH turn", SSH_TOOL_WAIT_MS);
      return "error" in outcome ? failure(outcome.error) : { content: [{ type: "text" as const, text: outcome.text }] };
    },
  });
});
