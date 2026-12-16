import { CAPTURE_SKIP_TOOLS } from "@ucch/protocol/plain";
import { capture } from "./capture-store.js";

async function main() {
  const deadline = Date.now() + 3000;
  const timer = setTimeout(() => process.exit(0), 3000);
  try {
    let input = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) input += chunk;
    const { tool_name: tool, tool_input: args, tool_response: response } = JSON.parse(input);
    if (CAPTURE_SKIP_TOOLS.includes(tool.replace(/^mcp__.*?__/, "")) || response?.isImage) return;

    let text: string;
    let title: string;
    let replace: (excerpt: string) => unknown;
    if (tool === "Bash") {
      const stdout = response.stdout ?? "";
      const stderr = response.stderr ?? "";
      if (typeof stdout !== "string" || typeof stderr !== "string") return;
      text = stdout && stderr ? stdout + "\n[stderr]\n" + stderr : stdout || stderr;
      title = args?.command ?? tool;
      replace = excerpt => {
        if (!stderr) return { ...response, stdout: excerpt };
        if (!stdout) return { ...response, stderr: excerpt };
        return { ...response, stdout: excerpt, stderr: "" };
      };
    } else if (tool === "WebFetch") {
      text = response.result;
      title = args?.url ?? tool;
      replace = result => ({ ...response, result });
    } else if (tool.startsWith("mcp__")) {
      title = JSON.stringify(args ?? {});
      if (Array.isArray(response)) {
        if (!response.every(block => block.type === "text" && typeof block.text === "string")) return;
        text = response.map(block => block.text).join("\n");
        replace = excerpt => [{ type: "text", text: excerpt }];
      } else {
        text = response;
        replace = excerpt => excerpt;
      }
    } else return;
    if (typeof text !== "string") return;
    const excerpt = await capture(tool, title, text);
    if (!excerpt) return;
    const output = JSON.stringify({
      hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: replace(excerpt) },
    });
    if (Date.now() < deadline) process.stdout.write(output);
  } finally {
    clearTimeout(timer);
  }
}

// Claude retains the original result when the hook exits successfully without output.
await main().catch(() => {});
