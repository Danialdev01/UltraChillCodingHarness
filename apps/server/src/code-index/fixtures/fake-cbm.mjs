// A stand-in for codebase-memory-mcp over stdio, for cbm-client.test.ts:
// `env` answers with the environment it was started with, `exit` ends the
// process mid-call, as a crash would.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const server = new McpServer({ name: "codebase-memory-mcp", version: "0.12.1" });
server.registerTool("env", { inputSchema: {} }, async () => ({ content: [{ type: "text", text: JSON.stringify(process.env) }] }));
server.registerTool("exit", { inputSchema: {} }, async () => {
  process.stderr.write("fake cbm: exiting on request\n");
  process.exit(3);
});
await server.connect(new StdioServerTransport());
